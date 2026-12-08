/** @odoo-module **/

import { useEffect, useRef, useState, useSubEnv } from "@odoo/owl";
import { registry } from "@web/core/registry";
import { useDebounced } from "@web/core/utils/timing";
import { patch } from "@web/core/utils/patch";
import { X2ManyField } from "@web/views/fields/x2many/x2many_field";
import { ListRenderer } from "@web/views/list/list_renderer";

const formatters = registry.category("formatters");

/** Lowercase and strip accents so "cafe" matches "Café". */
function normalize(text) {
    return String(text)
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase();
}

/** Returns the searchable text of one field value of a record. */
function fieldValueToText(record, fieldName) {
    const field = record.fields[fieldName];
    const value = record.data[fieldName];
    if (!field || value === false || value === null || value === undefined) {
        return "";
    }
    switch (field.type) {
        case "boolean":
        case "binary":
        case "properties":
            return "";
        case "many2one":
            // Odoo 16: [id, display_name]
            return Array.isArray(value) ? value[1] || "" : value.display_name || "";
        case "one2many":
        case "many2many":
            return (value.records || [])
                .map((r) => r.data.display_name || r.data.name || "")
                .join(" ");
        case "selection": {
            const option = (field.selection || []).find((opt) => opt[0] === value);
            return option ? option[1] : String(value);
        }
        case "html":
            return String(value).replace(/<[^>]*>/g, " ");
        case "char":
        case "text":
            return String(value);
    }
    // numbers, dates, monetary...: formatted value + raw value
    let formatted = "";
    const formatter = formatters.get(field.type, null);
    if (formatter) {
        try {
            formatted = formatter(value, { field, data: record.data }) || "";
        } catch {
            formatted = "";
        }
    }
    return typeof value === "object" ? formatted : `${formatted} ${value}`;
}

patch(X2ManyField.prototype, "odoo_inline_search.X2ManyField", {
    setup() {
        this._super(...arguments);
        this.inlineSearchState = useState({
            open: false,
            input: "",
            query: "",
            allPages: false, // all the lines of the x2many are loaded on a single page
            loadingAll: false,
            saving: false,
            originalLimit: null, // page size to restore when leaving "all pages" mode
        });
        this.inlineSearchInputRef = useRef("inlineSearchInput");
        this.applyInlineSearch = useDebounced(() => this.applyInlineSearchQuery(), 150);
        // Shared with the embedded ListRenderer.
        useSubEnv({
            inlineSearch:
                this.viewMode === "list"
                    ? {
                          state: this.inlineSearchState,
                          matches: (record) => this.inlineSearchMatches(record),
                      }
                    : null,
        });
        useEffect(
            (open) => {
                if (open && this.inlineSearchInputRef.el) {
                    this.inlineSearchInputRef.el.focus();
                }
            },
            () => [this.inlineSearchState.open]
        );
    },

    get showInlineSearch() {
        return (
            this.viewMode === "list" &&
            (this.list.records.length > 0 || this.inlineSearchState.open)
        );
    },

    /** True when some lines of the x2many are on other pages (not loaded). */
    get inlineSearchIsPartial() {
        return this.list.count > this.list.records.length;
    },

    /**
     * Applies the typed text as search query. The search always covers all the
     * lines: when the list has several pages, every line is first loaded on a
     * single page (restored to normal paging when the search is closed).
     */
    async applyInlineSearchQuery() {
        const state = this.inlineSearchState;
        state.query = state.input.trim();
        if (state.query && this.inlineSearchIsPartial) {
            await this.loadInlineSearchAllPages();
        }
    },

    get inlineSearchMatchCount() {
        return this.list.records.filter((r) => this.inlineSearchMatches(r)).length;
    },

    /** Field names of the list columns that can be searched. */
    get inlineSearchFieldNames() {
        const archInfo = this.activeField.views[this.viewMode] || {};
        return (archInfo.columns || [])
            .filter(
                (col) =>
                    col.type === "field" &&
                    !this.evalColumnInvisibleModifier(col.modifiers || {})
            )
            .map((col) => col.name);
    },

    inlineSearchMatches(record) {
        const terms = normalize(this.inlineSearchState.query).split(/\s+/).filter(Boolean);
        if (!terms.length) {
            return true;
        }
        const haystack = normalize(
            this.inlineSearchFieldNames.map((name) => fieldValueToText(record, name)).join(" ")
        );
        return terms.every((term) => haystack.includes(term));
    },

    openInlineSearch() {
        this.inlineSearchState.open = true;
    },

    async closeInlineSearch() {
        this.applyInlineSearch.cancel();
        await this.saveInlineSearchRecord();
        Object.assign(this.inlineSearchState, { open: false, input: "", query: "" });
        await this.restoreInlineSearchPaging();
    },

    /**
     * Saves the form record (e.g. the sale order) holding this x2many, including
     * the lines edited while searching. Only the main record of the form is
     * saved: inside a dialog (sub-record) the dialog's own Save button applies.
     * Invalid fields are reported by Odoo's usual notification.
     * @returns {Promise<boolean>} true when saved or nothing to save
     */
    async saveInlineSearchRecord() {
        const record = this.props.record;
        const state = this.inlineSearchState;
        if (state.saving || this.props.readonly || record !== record.model.root) {
            return true;
        }
        state.saving = true;
        try {
            // Odoo 16: isDirty is a synchronous getter
            if (!record.isDirty) {
                return true;
            }
            return await record.save();
        } finally {
            state.saving = false;
        }
    },

    /** Loads every line of the x2many on a single page so that they can all be searched. */
    async loadInlineSearchAllPages() {
        const state = this.inlineSearchState;
        if (state.loadingAll) {
            return;
        }
        const list = this.list;
        const originalLimit = state.originalLimit || list.limit;
        state.loadingAll = true;
        try {
            // a line being edited must be valid before changing page
            if (!(await list.unselectRecord(true))) {
                return;
            }
            await this.list.load({ limit: Math.max(this.list.count, originalLimit), offset: 0 });
            this.render(true);
        } finally {
            state.loadingAll = false;
        }
        if (this.list.records.length >= this.list.count) {
            Object.assign(state, { allPages: true, originalLimit });
        }
    },

    /** Goes back to the normal page size (first page). */
    async restoreInlineSearchPaging() {
        const state = this.inlineSearchState;
        const { allPages, originalLimit } = state;
        Object.assign(state, { allPages: false, originalLimit: null });
        if (allPages && originalLimit && this.list.limit !== originalLimit) {
            if (await this.list.unselectRecord(true)) {
                await this.list.load({ limit: originalLimit, offset: 0 });
                this.render(true);
            }
        }
    },

    onInlineSearchInput(ev) {
        this.inlineSearchState.input = ev.target.value;
        this.applyInlineSearch();
    },

    onInlineSearchKeydown(ev) {
        if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            this.closeInlineSearch();
        } else if (ev.key === "Enter") {
            ev.preventDefault();
            ev.stopPropagation();
            this.applyInlineSearch.cancel();
            (async () => {
                await this.applyInlineSearchQuery();
                await this.saveInlineSearchRecord();
                // saving reloads the record: make sure all the lines are still loaded
                await this.applyInlineSearchQuery();
                if (this.inlineSearchInputRef.el) {
                    this.inlineSearchInputRef.el.focus();
                }
            })();
        }
    },
});

patch(ListRenderer.prototype, "odoo_inline_search.ListRenderer", {
    setup() {
        this._super(...arguments);
        const inlineSearch = this.env.inlineSearch;
        if (inlineSearch) {
            this.inlineSearch = { state: useState(inlineSearch.state), matches: inlineSearch.matches };
        }
    },

    getRowClass(record) {
        let classNames = this._super(...arguments);
        if (
            this.inlineSearch &&
            this.inlineSearch.state.query &&
            !record.isInEdition &&
            !this.inlineSearch.matches(record)
        ) {
            classNames += " d-none o_inline_search_hidden";
        }
        return classNames;
    },
});

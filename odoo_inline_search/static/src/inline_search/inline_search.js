import {
    Plugin,
    providePlugins,
    proxy,
    signal,
    useConfig,
    useEffect,
    useScope,
} from "@odoo/owl";
import { evaluateBooleanExpr } from "@web/core/py_js/py";
import { registry } from "@web/core/registry";
import { patch } from "@web/core/utils/patch";
import { useDebounced } from "@web/core/utils/timing";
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
        case "many2one_reference":
        case "reference":
            if (Array.isArray(value)) {
                return value[1] || "";
            }
            return typeof value === "object" ? value.display_name || "" : String(value);
        case "one2many":
        case "many2many":
            return (value.records || []).map((r) => r.data.display_name || "").join(" ");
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
            formatted = formatter(value, { field }) || "";
        } catch {
            formatted = "";
        }
    }
    return typeof value === "object" ? formatted : `${formatted} ${value}`;
}

/**
 * Shares the search of an x2many field with its embedded ListRenderer (Owl 3
 * replacement of the sub-env used in Odoo 18).
 */
class InlineSearchPlugin extends Plugin {
    static id = "odoo_inline_search";
    search = useConfig("search");
}

patch(X2ManyField.prototype, {
    setup() {
        super.setup(...arguments);
        this.inlineSearchState = proxy({
            open: false,
            input: "",
            query: "",
            allPages: false, // all the lines of the x2many are loaded on a single page
            loadingAll: false,
            saving: false,
            originalLimit: null, // page size to restore when leaving "all pages" mode
        });
        this.inlineSearchInputRef = signal.ref();
        this.applyInlineSearch = useDebounced(() => this.applyInlineSearchQuery(), 150);
        if (this.props.viewMode === "list") {
            providePlugins([InlineSearchPlugin], {
                search: {
                    state: this.inlineSearchState,
                    matches: (record) => this.inlineSearchMatches(record),
                },
            });
        }
        useEffect(() => {
            const input = this.inlineSearchInputRef();
            if (input && this.inlineSearchState.open) {
                input.focus();
            }
        });
    },

    showInlineSearch() {
        return (
            this.props.viewMode === "list" &&
            (this.list.records.length > 0 || this.inlineSearchState.open)
        );
    },

    /** True when some lines of the x2many are on other pages (not loaded). */
    inlineSearchIsPartial() {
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
        if (state.query && this.inlineSearchIsPartial()) {
            await this.loadInlineSearchAllPages();
        }
    },

    inlineSearchMatchCount() {
        return this.list.records.filter((r) => this.inlineSearchMatches(r)).length;
    },

    /** Field names of the list columns that can be searched. */
    inlineSearchFieldNames() {
        const columns = this.archInfo.columns || [];
        const evalContext = this.list.evalContext;
        return columns
            .filter(
                (col) =>
                    col.type === "field" &&
                    !(col.column_invisible && evaluateBooleanExpr(col.column_invisible, evalContext))
            )
            .map((col) => col.name);
    },

    inlineSearchMatches(record) {
        const terms = normalize(this.inlineSearchState.query).split(/\s+/).filter(Boolean);
        if (!terms.length) {
            return true;
        }
        const haystack = normalize(
            this.inlineSearchFieldNames()
                .map((name) => fieldValueToText(record, name))
                .join(" ")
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
            if (!(await record.isDirty())) {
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
            await list.load({ limit: Math.max(list.count, originalLimit), offset: 0 });
        } finally {
            state.loadingAll = false;
        }
        // load() is a no-op when the line being edited is invalid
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
            await this.list.load({ limit: originalLimit, offset: 0 });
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
                this.inlineSearchInputRef()?.focus();
            })();
        }
    },
});

patch(ListRenderer.prototype, {
    setup() {
        super.setup(...arguments);
        // Only provided by an X2ManyField in list mode: other lists are left untouched.
        const plugin = useScope().pluginManager.getPluginById(InlineSearchPlugin.id);
        this.inlineSearch = plugin ? plugin.search : null;
    },

    getRowClass(record) {
        let classNames = super.getRowClass(...arguments);
        if (
            this.inlineSearch?.state.query &&
            !record.isInEdition &&
            !this.inlineSearch.matches(record)
        ) {
            classNames += " d-none o_inline_search_hidden";
        }
        return classNames;
    },
});

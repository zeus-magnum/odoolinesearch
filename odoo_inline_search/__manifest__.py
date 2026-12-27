{
    "name": "Inline One2many Search",
    "version": "20.0.1.0.0",
    "summary": "Search button to quickly filter the lines of any one2many / many2many list inside a form view",
    "description": """
Adds a search button to the toolbar of every embedded (one2many / many2many)
list in form views. Click it, type, and the lines are filtered instantly on
the visible columns (char, text, numbers, dates, many2one, selection, tags...).
The header of these lists stays fixed while scrolling their lines.
""",
    "category": "Productivity",
    "author": "Allwin",
    "license": "LGPL-3",
    "depends": ["web"],
    "data": [],
    "assets": {
        "web.assets_backend": [
            "odoo_inline_search/static/src/inline_search/inline_search.js",
            "odoo_inline_search/static/src/inline_search/inline_search.xml",
            "odoo_inline_search/static/src/inline_search/inline_search.scss",
        ],
    },
    "images": ["static/description/banner.png"],
    "installable": True,
    "application": False,
    "auto_install": False,
}

"""API Diff — Multi-APK API surface diffing (M9).

Compares two ActionCatalogs (for example, two versions of the same app)
and reports added, removed, and changed actions, including parameter,
authentication, risk-tag, and confidence changes.
"""

from packages.api_diff.src.differ import (
    ActionChange,
    CatalogDiff,
    FieldChange,
    diff_catalogs,
)

__all__ = ["ActionChange", "CatalogDiff", "FieldChange", "diff_catalogs"]

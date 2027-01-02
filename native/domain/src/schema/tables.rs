pub(super) const CLASSIFICATION_LOG: &str = "
CREATE TABLE IF NOT EXISTS classification_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    kind TEXT NOT NULL,
    classifier TEXT NOT NULL DEFAULT '',
    note TEXT
);
CREATE TABLE IF NOT EXISTS classification_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL REFERENCES classification_runs(id) ON DELETE CASCADE,
    booth_id TEXT NOT NULL,
    before_category TEXT,
    after_category TEXT,
    before_links TEXT NOT NULL DEFAULT '[]',
    after_links TEXT NOT NULL DEFAULT '[]',
    confidence REAL,
    unresolved_names TEXT NOT NULL DEFAULT '[]',
    before_state TEXT NOT NULL DEFAULT '{}',
    undone INTEGER NOT NULL DEFAULT 0,
    UNIQUE (run_id, booth_id)
);
CREATE INDEX IF NOT EXISTS idx_classification_entries_booth ON classification_entries(booth_id);
";

// v11. Files that automatic sync copied to, or found in, one remote folder. A sync client,
// another device, or the user may later rename, move, or delete the remote copy. Copying it
// again on every pass recreated the product folder each time, and Nextcloud kept renaming the
// new one to "7770415 2", "7770415 3", ... So a recorded file is only reported. Manual copies
// are recorded too. This is local state and stays out of the data export.
pub(super) const PUSHES_TABLE: &str = "CREATE TABLE IF NOT EXISTS remote_pushes (
    remote_root TEXT NOT NULL,
    booth_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY (remote_root, booth_id, filename)
);";

pub(super) const PURCHASES: &str = "
CREATE TABLE IF NOT EXISTS purchase_orders (
    order_id TEXT PRIMARY KEY,
    ordered_at TEXT,
    total_yen INTEGER,
    gift_detected INTEGER NOT NULL DEFAULT 0,
    gift_override INTEGER,
    list_title TEXT NOT NULL DEFAULT '',
    detail_read_at TEXT,
    source TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS purchase_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL REFERENCES purchase_orders(order_id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    booth_id TEXT NOT NULL,
    name TEXT NOT NULL,
    shop TEXT NOT NULL DEFAULT '',
    price_yen INTEGER,
    boost_yen INTEGER,
    quantity INTEGER NOT NULL DEFAULT 1,
    UNIQUE (order_id, booth_id, name)
);
CREATE INDEX IF NOT EXISTS idx_purchase_items_product ON purchase_items(booth_id);
CREATE TABLE IF NOT EXISTS purchase_labels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS purchase_item_labels (
    item_id INTEGER NOT NULL REFERENCES purchase_items(id) ON DELETE CASCADE,
    label_id INTEGER NOT NULL REFERENCES purchase_labels(id) ON DELETE CASCADE,
    PRIMARY KEY (item_id, label_id)
);
";

pub(super) const RECEIVED_GIFTS: &str = "
CREATE TABLE IF NOT EXISTS product_prices (
    booth_id TEXT PRIMARY KEY REFERENCES products(booth_id) ON DELETE CASCADE,
    outcome TEXT NOT NULL,
    variations_json TEXT NOT NULL DEFAULT '[]',
    checked_at TEXT NOT NULL
);
";

pub(super) const UNITY_PROJECT_TABLES: &str = "
CREATE TABLE IF NOT EXISTS unity_projects (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    manual INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    thumbnail_path TEXT,
    thumbnail_source TEXT
);
CREATE TABLE IF NOT EXISTS unity_project_avatars (
    project_id TEXT NOT NULL REFERENCES unity_projects(id) ON DELETE CASCADE,
    avatar_id TEXT NOT NULL REFERENCES avatars(id) ON DELETE CASCADE,
    PRIMARY KEY (project_id, avatar_id)
);
CREATE INDEX IF NOT EXISTS unity_project_avatars_by_avatar ON unity_project_avatars(avatar_id);
";

pub(super) const BOOTH_ACCOUNT_TABLES: &str = "
CREATE TABLE IF NOT EXISTS booth_accounts (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT 'blue',
    display_name TEXT NOT NULL DEFAULT '',
    pixiv_id TEXT NOT NULL DEFAULT '',
    avatar_url TEXT NOT NULL DEFAULT '',
    store_id TEXT NOT NULL UNIQUE,
    library_walk_complete INTEGER NOT NULL DEFAULT 0,
    purchase_history_complete INTEGER NOT NULL DEFAULT 0,
    last_library_import_at TEXT,
    last_purchase_import_at TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS booth_account_products (
    account_id TEXT NOT NULL REFERENCES booth_accounts(id) ON DELETE CASCADE,
    booth_id TEXT NOT NULL,
    received_gift INTEGER,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (account_id, booth_id)
);
CREATE INDEX IF NOT EXISTS idx_booth_account_products_booth
    ON booth_account_products(booth_id);
CREATE TABLE IF NOT EXISTS booth_account_files (
    account_id TEXT NOT NULL REFERENCES booth_accounts(id) ON DELETE CASCADE,
    booth_id TEXT NOT NULL,
    variation TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL,
    downloadable_id TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (account_id, booth_id, variation, filename)
);
CREATE INDEX IF NOT EXISTS idx_booth_account_files_booth
    ON booth_account_files(booth_id);
CREATE INDEX IF NOT EXISTS idx_booth_account_files_downloadable
    ON booth_account_files(booth_id, downloadable_id);
CREATE TABLE IF NOT EXISTS extension_known_products (
    booth_id TEXT PRIMARY KEY,
    seen_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS extension_current_files (
    booth_id TEXT NOT NULL,
    variation TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL,
    downloadable_id TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (booth_id, variation, filename)
);
CREATE INDEX IF NOT EXISTS idx_extension_current_files_booth
    ON extension_current_files(booth_id);
CREATE TABLE IF NOT EXISTS extension_purchase_walk_orders (
    walk_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (walk_id, order_id)
);
CREATE INDEX IF NOT EXISTS idx_extension_purchase_walk_orders_order
    ON extension_purchase_walk_orders(order_id);
";

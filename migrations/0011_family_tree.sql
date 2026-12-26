-- Family Tree state storage for /family-tree
CREATE TABLE IF NOT EXISTS family_tree_state (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Format is immutable. Existing reservations and disposable membership rows are all Share.
ALTER TABLE pool_registry ADD COLUMN pool_type TEXT NOT NULL DEFAULT 'share' CHECK (pool_type IN ('share', 'survivor'));
ALTER TABLE membership_projection ADD COLUMN pool_type TEXT NOT NULL DEFAULT 'share' CHECK (pool_type IN ('share', 'survivor'));

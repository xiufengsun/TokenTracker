-- The random share ID is separate from account IDs and profile visibility.
CREATE TABLE tt_wrapped_shares (
  user_id TEXT NOT NULL REFERENCES tt_auth_accounts(id) ON DELETE CASCADE,
  year INTEGER NOT NULL CHECK(year BETWEEN 2000 AND 2100),
  share_id TEXT NOT NULL UNIQUE CHECK(length(share_id)=32 AND share_id NOT GLOB '*[^0-9a-f]*'),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND length(snapshot)<=163840),
  PRIMARY KEY(user_id,year)
) STRICT, WITHOUT ROWID;

CREATE TABLE nfl_schedule_revision (
  source TEXT NOT NULL CHECK (source IN ('reviewed','replay')),
  season_year INTEGER NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  published_at TEXT NOT NULL,
  reference TEXT NOT NULL,
  reviewer TEXT NOT NULL,
  reason TEXT NOT NULL,
  games_json TEXT NOT NULL CHECK (json_array_length(games_json) = 272),
  PRIMARY KEY (source, season_year, revision)
);

CREATE TABLE nfl_schedule_game_revision (
  source TEXT NOT NULL,
  season_year INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  game_id TEXT NOT NULL,
  week INTEGER NOT NULL CHECK (week BETWEEN 1 AND 18),
  home_team_id TEXT NOT NULL,
  away_team_id TEXT NOT NULL CHECK (away_team_id <> home_team_id),
  kickoff TEXT,
  lock_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('scheduled','postponed','cancelled','no_contest')),
  provider_event_id TEXT,
  provider_home TEXT,
  provider_away TEXT,
  PRIMARY KEY (source, season_year, revision, game_id),
  UNIQUE (source, season_year, revision, provider_event_id),
  FOREIGN KEY (source, season_year, revision) REFERENCES nfl_schedule_revision (source, season_year, revision)
);

CREATE INDEX nfl_schedule_week ON nfl_schedule_game_revision (source, season_year, revision, week);

CREATE INDEX nfl_schedule_provider_history ON nfl_schedule_game_revision (source, provider_event_id) WHERE provider_event_id IS NOT NULL;

-- Provider timestamps may omit milliseconds; compare in the calendar's canonical UTC form.
CREATE INDEX nfl_schedule_provider_kickoff ON sports_event (strftime('%Y-%m-%dT%H:%M:%fZ', starts_at)) WHERE league = 'nfl' AND postseason = 0 AND omitted_at IS NULL;

-- D1 serializes the checks and the whole calendar publication in one INSERT.
CREATE TRIGGER nfl_schedule_validate_revision BEFORE INSERT ON nfl_schedule_revision BEGIN
  SELECT RAISE(IGNORE) WHERE EXISTS (
    SELECT 1 FROM nfl_schedule_revision r WHERE r.source = NEW.source AND r.season_year = NEW.season_year AND r.revision = NEW.revision
      AND r.games_json = NEW.games_json AND r.reference = NEW.reference AND r.reviewer = NEW.reviewer AND r.reason = NEW.reason
  );
  SELECT RAISE(ABORT, 'NFL schedule revision must be the next revision') WHERE NEW.revision <> 1 + COALESCE((
    SELECT MAX(r.revision) FROM nfl_schedule_revision r WHERE r.source = NEW.source AND r.season_year = NEW.season_year
  ), 0);
  SELECT RAISE(ABORT, 'NFL schedule requires a trusted publication clock') WHERE NEW.published_at IS NULL OR NEW.published_at < (
    SELECT r.published_at FROM nfl_schedule_revision r WHERE r.source = NEW.source AND r.season_year = NEW.season_year AND r.revision = NEW.revision - 1
  );
  SELECT RAISE(ABORT, 'Initial NFL schedule must be published before first kickoff') WHERE NEW.revision = 1 AND EXISTS (
    SELECT 1 FROM json_each(NEW.games_json) j WHERE j.value ->> '$.kickoff' <= NEW.published_at
  );
  SELECT RAISE(ABORT, 'NFL schedule correction changes game identity, week, or orientation') WHERE NEW.revision > 1 AND EXISTS (
    SELECT 1 FROM json_each(NEW.games_json) j LEFT JOIN nfl_schedule_game_revision g
      ON g.source = NEW.source AND g.season_year = NEW.season_year AND g.revision = NEW.revision - 1 AND g.game_id = j.value ->> '$.id'
    WHERE g.game_id IS NULL OR g.week <> j.value ->> '$.week'
      OR g.home_team_id <> j.value ->> '$.home' OR g.away_team_id <> j.value ->> '$.away'
  );
  SELECT RAISE(ABORT, 'NFL provider ID already claimed by another game') WHERE EXISTS (
    SELECT 1 FROM json_each(NEW.games_json) j JOIN nfl_schedule_game_revision g
      ON g.source = NEW.source AND g.provider_event_id = j.value ->> '$.providerEventId'
    WHERE g.season_year <> NEW.season_year OR g.game_id <> j.value ->> '$.id'
  );
  SELECT RAISE(ABORT, 'Ambiguous NFL provider remap: prior link must be present, omitted, and have no terminal history') WHERE EXISTS (
    SELECT 1 FROM json_each(NEW.games_json) j JOIN nfl_schedule_game_revision g
      ON g.source = NEW.source AND g.season_year = NEW.season_year AND g.revision = NEW.revision - 1 AND g.game_id = j.value ->> '$.id'
    LEFT JOIN sports_event e ON e.provider_event_id = g.provider_event_id
    WHERE g.provider_event_id IS NOT NULL AND g.provider_event_id IS NOT (j.value ->> '$.providerEventId')
      AND (j.value ->> '$.providerEventId' IS NULL OR e.id IS NULL OR e.omitted_at IS NULL OR e.omitted_at > NEW.published_at
        OR e.correction_version <> '0' OR e.status IN ('final','cancelled','no_contest'))
  );
  SELECT RAISE(ABORT, 'NFL provider mapping requires a present NFL event with the reviewed kickoff and home/away orientation') WHERE EXISTS (
    SELECT 1 FROM json_each(NEW.games_json) j
    LEFT JOIN nfl_schedule_game_revision g ON g.source = NEW.source AND g.season_year = NEW.season_year AND g.revision = NEW.revision - 1 AND g.game_id = j.value ->> '$.id'
    LEFT JOIN sports_event e ON e.provider_event_id = j.value ->> '$.providerEventId'
      AND e.league = 'nfl' AND e.postseason = 0 AND e.omitted_at IS NULL AND e.last_polled_at <= NEW.published_at
      AND strftime('%Y-%m-%dT%H:%M:%fZ', e.starts_at) = j.value ->> '$.kickoff' AND e.home_team = j.value ->> '$.providerHome' AND e.away_team = j.value ->> '$.providerAway'
    WHERE j.value ->> '$.providerEventId' IS NOT NULL AND g.provider_event_id IS NOT (j.value ->> '$.providerEventId') AND e.id IS NULL
  );
  SELECT RAISE(ABORT, 'Ambiguous NFL provider mapping: more than one active ID matches the game') WHERE EXISTS (
    SELECT 1 FROM json_each(NEW.games_json) j
    LEFT JOIN nfl_schedule_game_revision g ON g.source = NEW.source AND g.season_year = NEW.season_year AND g.revision = NEW.revision - 1 AND g.game_id = j.value ->> '$.id'
    JOIN sports_event e ON e.provider_event_id <> j.value ->> '$.providerEventId'
      AND e.league = 'nfl' AND e.postseason = 0 AND e.omitted_at IS NULL AND e.last_polled_at <= NEW.published_at
      AND strftime('%Y-%m-%dT%H:%M:%fZ', e.starts_at) = j.value ->> '$.kickoff'
      AND ((e.home_team = j.value ->> '$.providerHome' AND e.away_team = j.value ->> '$.providerAway')
        OR (e.home_team = j.value ->> '$.providerAway' AND e.away_team = j.value ->> '$.providerHome'))
    WHERE j.value ->> '$.providerEventId' IS NOT NULL AND g.provider_event_id IS NOT (j.value ->> '$.providerEventId')
  );
END;

CREATE TRIGGER nfl_schedule_publish_week_games AFTER INSERT ON nfl_schedule_revision BEGIN
  INSERT INTO nfl_schedule_game_revision (source, season_year, revision, game_id, week, home_team_id, away_team_id, kickoff, lock_at, status, provider_event_id, provider_home, provider_away)
  SELECT NEW.source, NEW.season_year, NEW.revision, j.value ->> '$.id', j.value ->> '$.week', j.value ->> '$.home', j.value ->> '$.away', j.value ->> '$.kickoff',
    CASE WHEN g.lock_at <= NEW.published_at THEN g.lock_at ELSE j.value ->> '$.kickoff' END,
    j.value ->> '$.status', j.value ->> '$.providerEventId', j.value ->> '$.providerHome', j.value ->> '$.providerAway'
  FROM json_each(NEW.games_json) j LEFT JOIN nfl_schedule_game_revision g
    ON g.source = NEW.source AND g.season_year = NEW.season_year AND g.revision = NEW.revision - 1 AND g.game_id = j.value ->> '$.id';
END;

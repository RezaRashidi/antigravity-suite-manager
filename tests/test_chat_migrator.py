"""Unit tests for One-Shot Legacy Chat Migrator (v2.5.5 -> v2.6.0)."""

from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from antigravity_suite.migration.chat_migrator import (
    check_ide_version,
    parse_version_tuple,
    plan_migration,
    run_migration,
)


class TestChatMigrator(unittest.TestCase):
    def test_parse_version_tuple(self):
        self.assertEqual(parse_version_tuple("2.6.0"), (2, 6, 0))
        self.assertEqual(parse_version_tuple("v2.5.5"), (2, 5, 5))
        self.assertEqual(parse_version_tuple("1.107.0"), (1, 107, 0))
        self.assertEqual(parse_version_tuple("Unknown"), (0, 0, 0))

    def test_check_ide_version(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_ide = str(Path(tmp) / "antigravity-ide")
            Path(fake_ide).mkdir()
            with patch("antigravity_suite.migration.chat_migrator.inspect_ide_dir") as mock_insp:
                mock_insp.return_value = {"version": "2.6.0", "path": fake_ide}
                res = check_ide_version(fake_ide)
                self.assertEqual(res["version"], "2.6.0")
                self.assertTrue(res["is_v260_plus"])
                self.assertTrue(res["supported"])

                mock_insp.return_value = {"version": "2.5.5", "path": fake_ide}
                res = check_ide_version(fake_ide)
                self.assertEqual(res["version"], "2.5.5")
                self.assertFalse(res["is_v260_plus"])
                self.assertFalse(res["supported"])

    def test_plan_migration_detects_unmigrated_chats(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            vscdb_path = tmp_path / "state.vscdb"
            con = sqlite3.connect(vscdb_path)
            con.cursor().execute("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);")
            con.commit()
            con.close()

            m_dir = tmp_path / ".gemini" / "antigravity"
            m_dir.mkdir(parents=True, exist_ok=True)
            m_db = m_dir / "conversation_summaries.db"
            con_m = sqlite3.connect(m_db)
            cur_m = con_m.cursor()
            cur_m.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT);")
            cur_m.execute("INSERT INTO conversation_summaries VALUES ('conv-1', 'Test 1');")
            con_m.commit()
            con_m.close()

            with patch("antigravity_suite.migration.chat_migrator.discover_candidate_vscdbs", return_value=[vscdb_path]):
                plan = plan_migration(tmp_path)
                self.assertEqual(plan["legacy_total"], 0)
                self.assertEqual(plan["to_migrate_count"], 0)
                self.assertEqual(plan["total_existing_v260"], 1)

    def test_run_migration_one_shot(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            with patch("antigravity_suite.migration.chat_migrator.check_ide_version") as mock_v, \
                 patch("antigravity_suite.migration.chat_migrator.plan_migration") as mock_p, \
                 patch("antigravity_suite.migration.chat_migrator.merge_histories") as mock_m:
                mock_v.return_value = {"version": "2.6.0", "is_v260_plus": True}
                mock_p.side_effect = [
                    {"legacy_total": 5, "already_in_v260": 2, "to_migrate_count": 3, "total_existing_v260": 2},
                    {"legacy_total": 5, "already_in_v260": 5, "to_migrate_count": 0, "total_existing_v260": 5},
                ]

                class DummyStats:
                    def to_dict(self):
                        return {"migrated": 3}

                mock_m.return_value = DummyStats()

                res = run_migration(home=tmp_path)
                self.assertEqual(res["status"], "success")
                self.assertEqual(res["newly_migrated"], 3)
                self.assertEqual(res["total_v260_chats"], 5)
                mock_m.assert_called_once_with(quiet=True, force_rebuild=False, user_home=tmp_path, skip_backup=False)


if __name__ == "__main__":
    unittest.main()

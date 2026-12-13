"""Tests for Subagent Detection, Isolation, and History Leak Prevention."""

import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from antigravity_suite.history.deletion_manifest import load_manifest, save_manifest
from antigravity_suite.history.deletion_sync import detect_and_sync_deletions
from antigravity_suite.history.models import ConversationSummary, SyncStats
from antigravity_suite.history.reconstruction import reconstruct_missing_databases
from antigravity_suite.history.sqlite_schema import ensure_summaries_schema
from antigravity_suite.history.sqlite_store import upsert_summary
from antigravity_suite.history.subagents import discover_subagent_uuids, purge_subagents_from_store


class TestSubagentsIsolation(unittest.TestCase):
    def test_discover_subagent_uuids(self):
        with tempfile.TemporaryDirectory() as tmp:
            brain_pool = Path(tmp) / "brain"
            parent_uuid = "11111111-2222-3333-4444-555555555555"
            sub_uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
            sub_dir = brain_pool / parent_uuid / ".system_generated" / "subagents"
            sub_dir.mkdir(parents=True)
            (sub_dir / f"{sub_uuid}.json").write_text(
                json.dumps({"conversationId": sub_uuid, "state": "SUBAGENT_STATE_ALIVE"}),
                encoding="utf-8",
            )

            discovered = discover_subagent_uuids([brain_pool])
            self.assertIn(sub_uuid, discovered)
            self.assertNotIn(parent_uuid, discovered)

    def test_subagent_skipped_during_reconstruction(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            brain_pool = tmp_path / "brain"
            sub_uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
            log_dir = brain_pool / sub_uuid / ".system_generated" / "logs"
            log_dir.mkdir(parents=True)
            (log_dir / "transcript.jsonl").write_text('{"step_index": 0}\n', encoding="utf-8")

            conv_dir = tmp_path / "conversations"
            conv_dir.mkdir(parents=True)

            reconstructed = reconstruct_missing_databases(
                brain_pools=[str(brain_pool)],
                master_brain_dir=brain_pool,
                master_conv_dir=conv_dir,
                subagents={sub_uuid},
            )
            self.assertEqual(reconstructed, 0)
            self.assertFalse((conv_dir / f"{sub_uuid}.db").exists())

    def test_purge_subagents_from_store(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            conv_dir = tmp_path / "conversations"
            conv_dir.mkdir(parents=True)
            sub_uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
            fake_db = conv_dir / f"{sub_uuid}.db"
            fake_db.write_text("fake db", encoding="utf-8")

            db_sum = tmp_path / "conversation_summaries.db"
            con = sqlite3.connect(str(db_sum))
            ensure_summaries_schema(con)

            summary = ConversationSummary(
                conversation_id=sub_uuid,
                title="Subagent Task",
                parent_conversation_id="11111111-2222-3333-4444-555555555555",
                nesting_depth=1,
            )
            upsert_summary(con, summary)

            purged = purge_subagents_from_store(conv_dir, con, {sub_uuid})
            self.assertEqual(purged, 1)
            self.assertFalse(fake_db.exists())

            rows = con.cursor().execute(
                "SELECT count(*) FROM conversation_summaries WHERE conversation_id = ?;",
                (sub_uuid,),
            ).fetchone()
            self.assertEqual(rows[0], 0)
            con.close()

    def test_subagent_never_purged_by_deletion_sync(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            brain, sub_id = tmp_path / "brain", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
            tr = brain / sub_id / ".system_generated" / "logs" / "transcript.jsonl"
            tr.parent.mkdir(parents=True)
            tr.write_text('{"step": 1}\n', encoding="utf-8")
            con = sqlite3.connect(str(tmp_path / "conversation_summaries.db"))
            ensure_summaries_schema(con)
            m = load_manifest(tmp_path)
            m["known_app_ids"] = [sub_id]
            save_manifest(tmp_path, m)
            stats = SyncStats()
            self.assertEqual(detect_and_sync_deletions(tmp_path, [], [], [str(brain)], {}, stats, con, subagents={sub_id}), 0)
            self.assertTrue(tr.is_file())
            m2 = load_manifest(tmp_path)
            self.assertNotIn(sub_id, m2.get("tombstones", {}))
            self.assertNotIn(sub_id, m2.get("known_app_ids", []))
            con.close()


if __name__ == "__main__":
    unittest.main()

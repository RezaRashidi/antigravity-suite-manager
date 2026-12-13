"""Tests for case-insensitive model deletion and safe preload dynamic sync."""

import json
import subprocess
import unittest
from pathlib import Path


class TestModelDeletionAndSyncSafety(unittest.TestCase):
    def test_case_insensitive_model_deletion(self):
        node_code = """
        const { ModelStore } = require('./vendor/antigravity-model-proxy/dist/modelStore');
        const fs = require('fs');
        const tmp = '/tmp/test_del_' + Date.now() + '.json';
        fs.writeFileSync(tmp, JSON.stringify({
            models: [
                { name: 'models/gateway/OC-Jev', externalModelName: 'oc/jev', displayName: 'OC/JEV', provider: 'gateway' },
                { name: 'models/gateway/Keep-Me', externalModelName: 'keep/me', displayName: 'Keep Me', provider: 'gateway' }
            ]
        }));
        const store = new ModelStore(tmp, null);
        store.delete('oc/jev');
        const remaining = store.read();
        fs.unlinkSync(tmp);
        console.log(JSON.stringify(remaining.map(m => m.name)));
        """
        res = subprocess.run(["node", "-e", node_code], capture_output=True, text=True, check=True)
        rem = json.loads(res.stdout.strip())
        self.assertEqual(rem, ["models/gateway/Keep-Me"])

    def test_delete_by_display_name_case_insensitive(self):
        node_code = """
        const { ModelStore } = require('./vendor/antigravity-model-proxy/dist/modelStore');
        const fs = require('fs');
        const tmp = '/tmp/test_del2_' + Date.now() + '.json';
        fs.writeFileSync(tmp, JSON.stringify({
            models: [
                { name: 'models/p/m1', externalModelName: 'x1', displayName: 'Alpha Beta', provider: 'p' },
                { name: 'models/p/m2', externalModelName: 'x2', displayName: 'Gamma Delta', provider: 'p' }
            ]
        }));
        const store = new ModelStore(tmp, null);
        store.delete('alpha beta');
        const remaining = store.read();
        fs.unlinkSync(tmp);
        console.log(JSON.stringify(remaining.map(m => m.name)));
        """
        res = subprocess.run(["node", "-e", node_code], capture_output=True, text=True, check=True)
        rem = json.loads(res.stdout.strip())
        self.assertEqual(rem, ["models/p/m2"])

    def test_custom_ipc_no_raw_redux_injection(self):
        content = Path("vendor/antigravity-model-proxy/dist/customIpc.js").read_text(encoding="utf-8")
        self.assertNotIn("executeJavaScript(injectionScript)", content)
        self.assertNotIn("type: 'userStatus/setUserStatus', payload: payload", content)
        self.assertIn("win.webContents?.getURL()", content)
        self.assertIn("Connect-Protocol-Version", content)

    def test_preload_dynamic_filtering_logic(self):
        parts = sorted(Path("vendor/antigravity-model-proxy/dist/preload_parts").glob("*.js"))
        preload = "\n".join(p.read_text(encoding="utf-8") for p in parts)
        self.assertIn("deletedModelIdentifiers", preload)
        self.assertIn("recordDeletedModel", preload)
        self.assertIn("clientModelSorts", preload)
        self.assertIn("cfg?.modelOrAlias?.choice", preload)
        self.assertIn("webFrame.executeJavaScript", preload)
        self.assertIn("client.getUserStatus", preload)
        self.assertIn("userStatus/setUserStatus", preload)
        self.assertIn("startNode.current || startNode", preload)


if __name__ == "__main__":
    unittest.main()

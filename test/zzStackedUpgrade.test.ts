import { assert } from "chai";
import { getCacheEngineTag, getEngine } from "../src/settings";
import {
  saveCachedTranslation,
  flushTranslationCacheIndex,
  peekTranslation,
} from "../src/translationCache";
import { openTranslationCheckpoint } from "../src/zoteroCheckpoint";

describe("same-ID packaged upgrade in the disposable scaffold profile", function () {
  it("keeps a v4 paragraph and a v1 checkpoint across XPI replacement", async function () {
    this.timeout(30000);
    const env = Components.classes["@mozilla.org/process/environment;1"].getService(
      Components.interfaces.nsIEnvironment,
    );
    const from = env.get("BR_OLD_XPI"),
      to = env.get("BR_NEW_XPI");
    if (!from || !to) return this.skip();
    const { AddonManager } = ChromeUtils.importESModule(
      "resource://gre/modules/AddonManager.sys.mjs",
    );
    const install = async (path: string) =>
      AddonManager.installTemporaryAddon(Zotero.File.pathToFile(path));
    const old = await install(from);
    assert.equal(old.version, "0.6.3");
    const item = new Zotero.Item("document");
    await item.saveTx();
    try {
      const tag = getCacheEngineTag(),
        engine = getEngine();
      const text = "Existing paragraph",
        value = "已有段落";
      saveCachedTranslation(item.key, text, value, tag, () => false);
      flushTranslationCacheIndex();
      openTranslationCheckpoint(item.id, item.key, engine).record(text, { text: value, tag });
      const updated = await install(to);
      assert.equal(updated.id, old.id);
      assert.equal(updated.version, "0.6.4");
      assert.isTrue((await AddonManager.getAddonByID(updated.id)).isActive);
      assert.equal(getEngine(), engine);
      assert.equal(
        peekTranslation(item.key, text, [tag], () => true),
        value,
      );
      assert.equal(
        openTranslationCheckpoint(item.id, item.key, engine).get(text, () => true)?.text,
        value,
      );
    } finally {
      await item.eraseTx();
    }
  });
});

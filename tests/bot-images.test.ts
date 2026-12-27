import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractImages, workspacePath } from "../src/bot/images";
import { Slack } from "../src/shared/slack";

describe("answer images", () => {
  it("maps link targets to workspace paths", () => {
    expect(workspacePath("media/a.png")).toBe("media/a.png");
    expect(workspacePath("/workspace/media/a%20b.JPG")).toBe("media/a b.JPG");
    expect(workspacePath("./x.webp")).toBe("./x.webp");
    expect(workspacePath("https://example.com/a.png")).toBeUndefined();
    expect(workspacePath("/etc/a.png")).toBeUndefined();
    expect(workspacePath("media/notes.md")).toBeUndefined();
  });

  it("attaches image files inside the workspace and leaves the rest of the answer", async () => {
    const root = mkdtempSync(join(tmpdir(), "agi-img-"));
    const work = join(root, "workspace");
    mkdirSync(join(work, "media"), { recursive: true });
    writeFileSync(join(work, "media", "a.png"), "png");
    writeFileSync(join(root, "secret.png"), "secret");
    symlinkSync(join(root, "secret.png"), join(work, "media", "link.png"));
    const text = "Here it is:\n\n![Cover](/workspace/media/a.png)\n\n![Missing](media/none.png) ![Out](../secret.png) ![Link](media/link.png) ![Web](https://example.org/a.png)\n\nDone.";
    const { text: answer, images } = await extractImages(text, work);
    expect(images.map(image => [image.filename, image.title, new TextDecoder().decode(image.bytes)])).toEqual([["a.png", "Cover", "png"]]);
    expect(answer).toBe("Here it is:\n\n![Missing](media/none.png) ![Out](../secret.png) ![Link](media/link.png) ![Web](https://example.org/a.png)\n\nDone.");
  });

  it("uploads several files as one message", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body });
      if (url.includes("getUploadURLExternal")) return Response.json({ ok: true, upload_url: "https://files.slack.com/upload/x", file_id: `F${calls.length}` });
      if (url.startsWith("https://files.slack.com/")) return new Response("ok");
      return Response.json({ ok: true });
    }) as typeof fetch;
    const ids = await new Slack("xoxb", fetcher).uploadFiles("C1", "1.2", [
      { filename: "a.png", title: "A", bytes: new Uint8Array([1]) }, { filename: "b.png", title: "B", bytes: new Uint8Array([2, 3]) }]);
    expect(ids).toEqual(["F1", "F3"]);
    const complete = calls.filter(call => call.url.includes("completeUploadExternal"));
    expect(complete).toHaveLength(1);
    expect(JSON.parse(complete[0].body as string)).toEqual({ files: [{ id: "F1", title: "A" }, { id: "F3", title: "B" }], channel_id: "C1", thread_ts: "1.2" });
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EMAIL_KINDS, emailDesignBrief, emailReviewBrief } from "./design-prompts.js";
import { EMAIL_DESIGN_STANDARD_MD, EMAIL_DESIGN_STANDARD_VERSION } from "./email-design-standard.generated.js";

test("every kind gets a brief carrying the client's details and the craft rules", () => {
  for (const kind of EMAIL_KINDS) {
    const b = emailDesignBrief(kind, "Summer Blend, $22 a bag, ends Sunday", "orange and forest green");
    assert.match(b, new RegExp(`Design a ${kind} email`));
    assert.match(b, /Summer Blend, \$22 a bag, ends Sunday/);
    assert.match(b, /orange and forest green/);
    for (const rule of [/never stretched/, /No orphan word/, /real logo/, /One alignment axis/, /Two typefaces at most/, /photorealistic product shots/, /Never cartoons/, /never the same image twice/, /line up to the pixel/, /Gmail does not turn them blue/, /dark_full, images_off and outlook/, /100 is the floor/, /Promotions tab/]) {
      assert.match(b, rule, `${kind}: ${rule}`);
    }
  }
  assert.doesNotMatch(emailDesignBrief("sale", "x"), /Brand notes/);
});

test("the review brief renders every view and fixes in place", () => {
  const r = emailReviewBrief("tpl_123");
  assert.match(r, /get_workspace_template tpl_123/);
  assert.match(r, /save_template with templateId tpl_123/);
  assert.match(r, /mixed left edges/);
});

test("the bundled standard carries the craft checklist", () => {
  assert.equal(EMAIL_DESIGN_STANDARD_VERSION, "1.2.0");
  assert.match(EMAIL_DESIGN_STANDARD_MD, /Heading images keep their size on phones/);
  assert.match(EMAIL_DESIGN_STANDARD_MD, /## 15\. Looks designed, not generated/);
  assert.match(EMAIL_DESIGN_STANDARD_MD, /Real product photography/);
});

test("both prompts are registered on the server", () => {
  const src = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(src, /registerPrompt\(\s*"design-email"/);
  assert.match(src, /registerPrompt\(\s*"review-email-design"/);
});

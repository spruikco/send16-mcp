/**
 * Ready-made MCP prompts for designing email with any model (Claude, ChatGPT,
 * Cursor...). Clients that support prompts show them as one-click starters;
 * the same text is what a person would otherwise have to know to ask for.
 *
 * Why: 26 Nov 2026, an AI-made launch email scored 100 and still looked
 * template-made (mixed left edges, four typefaces, stock people instead of
 * product, uneven cards), and ChatGPT given a one-line ask produced a plain
 * template. The brief below carries the craft checklist (standard section 15)
 * and the check-before-showing loop into every design session.
 */

export const EMAIL_KINDS = ["launch", "sale", "newsletter", "winback", "restock", "event"] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];

const KIND_SHAPE: Record<EmailKind, string> = {
  launch:
    "A product launch. Hero: the product shot big on a brand-colour backdrop with display lettering, then a live headline, two lines of copy and one button. Then a tasting-notes or key-facts strip, a row of product cards (same structure each), one supporting section (how to use it, a recipe, a spec tile row), one short review, and the footer.",
  sale:
    "A sale or offer. Hero: the offer in display lettering with the product, then the code or the end date as live text and one button. Then the products on sale as identical cards with old and new price, a reason to act now (end date and time), and the footer.",
  newsletter:
    "A newsletter. Masthead with logo and issue name, then one lead story (photo, headline, two lines, link), two or three shorter stories as identical modules, one 'from the team' or event block, and the footer. One accent colour band per story type.",
  winback:
    "A win-back. Short and personal: a warm headline, what has changed since they were last here (new products, better prices), one incentive with a clear end date, one button, and the footer.",
  restock:
    "A back-in-stock or restock. The product photo big, 'it's back' as the headline, the price and how many are left or how long it lasts, one button, then two related products as identical cards.",
  event:
    "An event or tasting invite. Hero: a photo of the place or the thing, the event name in display lettering, then date, time (with am/pm) and address as live text, one button to RSVP or get directions, a short what-to-expect list, and the footer.",
};

/** The full design brief for one email. Plain text so any client can use it. */
export function emailDesignBrief(kind: EmailKind, brief: string, brand?: string): string {
  return `Design a ${kind} email for Send16 that could sit in the gallery on reallygoodemails.com. The details from the client:

${brief.trim()}
${brand?.trim() ? `\nBrand notes: ${brand.trim()}\n` : ""}
Shape: ${KIND_SHAPE[kind]}

Before you design:
1. Call get_email_guidelines (the Send16 standard merged with this workspace's brand kit) and get_brand. Use the brand's colours, logo and voice.
2. Look at one or two ${kind} emails from the same industry on reallygoodemails.com if you can browse, and name what you are taking from them.
3. Sort out photography first. Use the client's real product photos (create_upload_link if they have them). If there are none, generate photorealistic product shots with an image model, in the brand colours, on a clean colour backdrop. Never cartoons, clip art or flat illustrations unless the brand itself is illustrated, never stock people in place of the product, and never the same image twice.

Rules that make it look designed (all of them, every time):
- One alignment axis. Centre everything, or use one shared left edge. Never mix.
- One gutter: 24px each side on desktop, 20px on phones, in every section.
- Two typefaces at most. A display face only inside images (hero lettering, section titles), each image on a solid background that matches its band. All live text in Arial, Helvetica, sans-serif. No handwriting fonts.
- One top headline (30 to 36px live text right after the hero), section headlines 22 to 26px, body 16px or more.
- Each section on its own full-width colour band. Hero lettering, product, copy and button in one block with no dead gap.
- Product cards with identical structure and line counts so the buttons and links line up to the pixel. Badges go on the photo.
- One primary button (pill or rounded, 44px or taller). Everything else is a text link.
- Wrap street addresses and phone numbers in <a style="color:...;text-decoration:none;"> so Gmail does not turn them blue.
- Tables for layout, inline styles, 600px wide, two columns at most, stacking under 620px.
- Heading images cut to their text and shown at half their pixel width with max-width:100% (never stretched), so on a phone they stay bigger than the live headlines. No pills, dates or labels baked into photos; make them live HTML.
- No orphan word at the end of a headline or short paragraph at 375px (&nbsp; between the last two words). Letter-spaced top bars get a smaller phone size. No coloured border on one edge of a rounded card.
- Use the brand's real logo, top and footer. If the brand has app store listings, end with the official App Store and Google Play badges at equal height.

Then:
4. upload_images for every image (one or two per call), use the returned URLs, and save_template. Keep the templateId and pass it on every later save.
5. render_email_preview with views desktop, mobile, dark_full, images_off and outlook. Look at every image. Fix anything misaligned, cut off, unreadable or plain, and save again with the same templateId. The score must be 100, and 100 is the floor, not the finish.
6. send_template_test to the client's own address. Tell them it may land in the Promotions tab.
7. Report what you made, what you assumed, and anything you could not check.`;
}

/** Review an existing template against the same bar. */
export function emailReviewBrief(templateId: string): string {
  return `Review Send16 template ${templateId} the way a senior email designer would, then fix it.

1. get_workspace_template ${templateId} to read the HTML, then render_email_preview with views desktop, mobile, dark_full, images_off and outlook. Look at every image.
2. Check it against get_email_guidelines, especially section 15 (looks designed, not generated). List every fault you can see, specifically: mixed left edges or off-centre items, more than two typefaces or live text in a web font that will fall back, display text on transparent images, uneven cards or buttons, repeated or off-topic images, cartoons or stock people instead of the real product, dead gaps, text running off a 375px phone, Gmail-blue addresses on dark backgrounds.
3. Fix them all in the HTML and save_template with templateId ${templateId}. Re-render and repeat until nothing is left and the score is 100.
4. Say what you changed, and send_template_test to the client's own address only if they ask.`;
}

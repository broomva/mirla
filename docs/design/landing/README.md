# Mirla (`mirla.si`) landing prototype

Isolated marketing landing page prototype for **mirla.si**, grounded in the [Mirla design standard](../DESIGN.md), [tokens](../tokens.css), [visual catalog](../design-system.html), [living world study](../2026-12-16-living-world.html), and the real optical Liquid Glass implementation in [world/glass.js](../world/glass.js) and [world/glass.css](../world/glass.css).

Archived design exploration. No direction was selected for release. Review captures stay local.

## Local preview

Run from the repository root with Bun:

```sh
bun docs/design/landing/preview.ts
```

Then open `http://127.0.0.1:4173/landing/` in Chromium (or any modern browser; Chromium enables full SVG `backdrop-filter: url(#lens)` refraction, while other engines fall back cleanly to tinted blur or solid surfaces).

To use a custom port:

```sh
bun docs/design/landing/preview.ts 4321
```

## Interactive examples

Select **Explore the work** to scroll through four fictional briefs. All calculations and exports run locally. There are no agent calls, purchases or messages.

- **Create** — Drag the [parametric sculpture](sculpture.js), change the folds and download an OBJ mesh. Render a four-second clip in a foreground tab. Browsers without a supported recording format offer a PNG frame. Reduced motion starts rotation paused.
- **Code** — Play Lost Signal with touch or the arrow keys and Enter. Find the beacon in six pings or check the revealed location. Start again and open the saved HTML offline.
- **Research** — The [study](work.js) simulates combining elevation, walking time and accessibility observations. Toggle step-free routing at 0.6 m. Run the tide cycle through closures at 0.8, 1.4 and 2.1 m. Check the saved report against the map. The data is fictional.
- **Business** — Expand the launch below to compare stock, order and supplier draft.

## Business example

Choose **Business** to see the brief and test the Lumbre sample cart, budget, supplier quote and local downloads. The [example](launch.js) is scripted and uses fictional prices. It calls no model, places no orders and sends no messages. The budget covers roasting only. The storefront sells at a separate illustrative retail price.

## Review

- At $1,200, raise the quote from $10 to $14. Expect 85 bags, a $1,190 draft and a $12 counteroffer. Raise the budget to $1,400 to recover all 100 bags. Try the arrow keys on the slider.
- Check that reducing stock clamps the cart. Save all three drafts and open the HTML offline. It bundles the image, styles and cart and uses system fonts offline. Checkout stays disabled.
- Open **Explore concept art** in the closing section. Switch artwork with the arrow keys, zoom and close with Escape.
- Run `bun run check:fast` from the repository root.

## Scroll study

Choose **Explore the work** to start with a brief. On wide screens at least 700 pixels tall, scroll forward and back to fold the ribbon into the model. **Create** skips to its controls. Narrow screens use the natural entry into the viewport. Reduced motion opens directly on a still sculpture. Rendering a clip temporarily pauses the rotating preview.

## Later studies

With the same preview running, open any of these paths on the local server.

- [Afterdark](afterdark/index.html) at `/landing/afterdark/index.html`
- [Atlas](atlas/index.html) at `/landing/atlas/index.html`
- [Tidelight](tidelight/index.html) at `/landing/tidelight/index.html`
- [Horizon](horizon/index.html) at `/landing/horizon/index.html`
- [Prism](prism/index.html) at `/landing/prism/index.html`

Atlas shares artwork with Afterdark. Prism shares artwork with Horizon and uses WebGL2 for refraction. Append `?flat` to compare the glass treatment. The [creative brief](START-HERE.md) and [reference notes](REFERENCE-NOTES.md) capture the thinking behind the studies.

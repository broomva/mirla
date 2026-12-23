import { save } from "./save.js";

const get = (id) => document.getElementById(id);
const shop = document.querySelector(".shop");
function cart(root) {
	const [minus, plus] = root.querySelectorAll("button");
	const amount = root.querySelector("output");
	function update(delta) {
		const limit = Number(root.querySelector("#stock").textContent);
		const n = Math.max(1, Math.min(limit, Number(amount.value) + delta));
		amount.value = String(n);
		root.querySelector("strong").textContent = `$${n * 22}`;
		minus.disabled = n === 1;
		plus.disabled = n === limit;
	}
	minus.onclick = () => update(-1);
	plus.onclick = () => update(1);
	update(0);
	return update;
}
const refresh = cart(shop);
const money = (n) =>
	n.toLocaleString("en-US", {
		style: "currency",
		currency: "USD",
		maximumFractionDigits: 0,
	});
function revise(price) {
	const budget = get("budget").valueAsNumber;
	const goal = 100;
	get("amount").textContent = get("limit").textContent = money(budget);
	get("budget").setAttribute("aria-valuetext", money(budget));
	get("budget").oninput = () => revise(price);
	const bags = Math.min(goal, Math.floor(budget / price));
	const total = bags * price;
	const short = bags < goal;
	get("stock").textContent = bags;
	refresh(0);
	get("result").textContent = short
		? `I cut the first roast to ${bags} bags.`
		: "The shop is ready for 100 bags.";
	get("reason").textContent = short
		? `At $${price} a bag, 100 would put you ${money(price * goal - budget)} over budget. I capped the shop at ${bags} bags and drafted a ${money(total)} order. I’ll ask for a better rate if you approve.`
		: `I built the shop. At $${price} a bag, the roast costs ${money(total)}. That leaves ${money(budget - total)} in your budget. I’ll wait for your approval before I contact the roaster.`;
	get("quote").textContent =
		price === 14 ? "Restore the $10 quote" : "Raise the quote to $14 per bag";
	get("count").textContent = `${bags} bags available`;
	get("order").textContent = `${bags} × $${price} = ${money(total)}`;
	const draft = short
		? `Thanks for the quote. We can take ${bags} bags at $${price} each. Could you do $${budget / goal} per bag if we take all 100? Please hold the roast until we confirm.`
		: `Could you hold ${bags} bags of the Huila harvest at $${price} each and confirm the earliest roast date? Please wait for our go-ahead before roasting.`;
	get("message").textContent = `“${draft}”`;
	get("quote").onclick = () => {
		revise(price === 14 ? 10 : 14);
		if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
			for (const el of document.querySelectorAll(
				"#result,#order,#count,#message,#stock",
			))
				el.animate(
					[
						{ opacity: 0.4, translate: "0 5px" },
						{ opacity: 1, translate: "0" },
					],
					{ duration: 320, easing: "ease-out" },
				);
	};
	get("csv").onclick = () =>
		save(
			"lumbre-order.csv",
			"text/csv",
			`Coffee,Bags,USD per bag,Total USD,Status\r\nHuila 250g,${bags},${price},${total},Draft\r\n`,
		);
	get("reply").onclick = () => save("lumbre-draft.txt", "text/plain", draft);
}
revise(10);

// Bundle the visible storefront and its cart so the saved file also works offline.
get("site").onclick = async () => {
	const copy = shop.cloneNode(true);
	get("error").textContent = "";
	try {
		const img = copy.querySelector("img");
		const response = await fetch(img.src);
		if (!response.ok) throw Error();
		const reader = new FileReader();
		img.src = await new Promise((resolve, reject) => {
			reader.onload = () => resolve(reader.result);
			reader.onerror = reject;
			response
				.blob()
				.then((blob) => reader.readAsDataURL(blob))
				.catch(reject);
		});
		const sheet = document.querySelector('link[href="shop.css"]').sheet;
		const css = Array.from(sheet.cssRules, (rule) => rule.cssText).join("\n");
		save(
			"lumbre.html",
			"text/html",
			`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lumbre</title><style>body{margin:0;background:#160f0a}${css}.shop{min-height:100svh}</style>${copy.outerHTML}<script>(${cart})(document.querySelector(".shop"))</script></html>`,
		);
	} catch {
		get("error").textContent =
			"Couldn’t bundle the shop. Check the local preview connection and try again.";
	}
};

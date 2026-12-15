import { test, expect } from "@playwright/test";

const board = (name) => `/b/e2e-${name}-${Date.now().toString(36)}`;

/** Opens a page as a named person, in its own browser context, and records page errors. */
async function person(browser, name, errors) {
  const ctx = await browser.newContext({ acceptDownloads: true });
  await ctx.addInitScript((n) => localStorage.setItem("expanse-name", n), name);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/fonts\.g/.test(m.text())) errors.push(`${name} console: ${m.text()}`);
  });
  return page;
}

async function open(page, url) {
  await page.goto(url);
  await expect(page.locator("#net")).toContainText("Live");
}

async function sticky(page, x, y, text) {
  await page.keyboard.press("n");
  await page.mouse.click(x, y);
  await page.keyboard.type(text);
  await page.keyboard.press("Escape");
}

const pos = (page) =>
  page.$$eval(".it.sticky", (els) => els.map((e) => [e.textContent, e.style.transform]).sort());

let errors;
test.beforeEach(() => { errors = []; });
test.afterEach(() => { expect(errors).toEqual([]); });

test("two people edit the same board live", async ({ browser }) => {
  const url = board("live");
  const a = await person(browser, "Diego", errors), b = await person(browser, "Ana", errors);
  await open(a, url);
  await open(b, url);
  await expect(a.locator("#net")).toContainText("2 here");

  await sticky(a, 400, 300, "Ship it Friday");
  await expect(b.locator(".it.sticky")).toHaveText("Ship it Friday");

  // live cursor with the other person's name
  await b.mouse.move(700, 500);
  await b.mouse.move(720, 520);
  await expect(a.locator(".cu span")).toHaveText("Ana");

  // a drag lands in the same place for both
  const box = await a.locator(".it.sticky").boundingBox();
  await a.mouse.move(box.x + 30, box.y + 30);
  await a.mouse.down();
  await a.mouse.move(box.x + 230, box.y + 130, { steps: 8 });
  await a.mouse.up();
  await expect.poll(() => pos(b)).toEqual(await pos(a));

  // undo only touches your own change, and it syncs
  await sticky(b, 900, 600, "Ana's note");
  await expect(a.locator(".it.sticky")).toHaveCount(2);
  await a.keyboard.press("Control+z");
  await expect.poll(() => pos(b)).toEqual(await pos(a));
  await expect(a.locator(".it.sticky")).toHaveCount(2);

  // the board survives a reload
  await b.reload();
  await expect(b.locator(".it.sticky")).toHaveCount(2);
});

test("home page: create, rename, delete and restore a board", async ({ browser, request }) => {
  const h = await person(browser, "Lu", errors);
  const title = "Planning " + Date.now().toString(36);
  await h.goto("/");
  await h.click("#newTop");
  await h.fill("#nTitle", title);
  await h.click("#fNew .pri");
  await h.waitForURL(/\/b\//);
  await expect(h.locator("#title")).toHaveValue(title);
  await sticky(h, 400, 300, "First idea");
  await h.waitForTimeout(2500); // the board reports to the directory on a short timer

  await h.goto("/");
  const card = h.locator(".card", { hasText: title });
  await expect(card).toContainText("1 item");
  await card.locator(".more").click();
  await h.click("[data-ren]");
  await h.fill("#rTitle", title + " (final)");
  await h.click("#fRen .pri");
  await expect(h.locator(".card", { hasText: title + " (final)" })).toHaveCount(1);

  await h.locator(".card", { hasText: title }).locator(".more").click();
  await h.click("[data-del]");
  await h.click("#delOk");
  await expect(h.locator(".card", { hasText: title })).toHaveCount(0);
  await h.click("#trashSum");
  await h.locator("#trash .row", { hasText: title }).locator("[data-restore]").click();
  await expect(h.locator(".card", { hasText: title })).toHaveCount(1);

  // a write without the page's own Origin is refused
  const r = await request.post("/api/boards", { data: {}, headers: { origin: "https://evil.example" } });
  expect(r.status()).toBe(403);
});

test("comments: replies from two people both land, and resolve hides the pin", async ({ browser }) => {
  const url = board("comments");
  const a = await person(browser, "Diego", errors), b = await person(browser, "Ana", errors);
  await open(a, url);
  await open(b, url);

  await a.keyboard.press("c");
  await a.mouse.click(500, 400);
  await a.keyboard.type("Is this the right funnel?");
  await a.keyboard.press("Enter");
  await expect(b.locator(".it.comment")).toHaveCount(1);
  await expect(b.locator("#ccount")).toHaveText("1");

  await b.locator(".it.comment .pin").click();
  await expect(b.locator("#thread")).toBeVisible();
  await a.fill("#thIn", "Reply from Diego");
  await b.fill("#thIn", "Reply from Ana");
  await Promise.all([a.press("#thIn", "Enter"), b.press("#thIn", "Enter")]);
  // simultaneous replies are ordered by their timestamps, so either may come first
  const want = ["Is this the right funnel?", "Reply from Ana", "Reply from Diego"];
  for (const p of [a, b]) await expect.poll(async () => (await p.locator("#thList .msg p").allTextContents()).sort()).toEqual(want);

  await a.click("#thRes");
  await expect(b.locator("#ccount")).toHaveText("");
  await b.keyboard.press("Escape");
  await expect(b.locator(".it.comment")).toBeHidden();
});

test("templates, layout tools and connectors", async ({ browser }) => {
  const a = await person(browser, "Diego", errors);
  await open(a, board("layout"));

  await a.click("#esample");
  await a.locator("#tgrid button", { hasText: "Mind map" }).click();
  await expect(a.locator(".it.shape")).toHaveCount(7);
  await expect(a.locator("#links .hit")).toHaveCount(6);

  // align three loose stickies to the top, group them, then lock them
  await a.keyboard.press("Control+a");
  await a.keyboard.press("Delete");
  for (const [x, y, t] of [[300, 300, "A"], [560, 360, "B"], [900, 280, "C"]]) await sticky(a, x, y, t);
  await a.keyboard.press("Control+a");
  await a.click("[data-act=align]");
  await a.click("[data-act=al][data-v=at]");
  const tops = await a.$$eval(".it.sticky", (els) => new Set(els.map((e) => e.style.transform.split(",")[1])).size);
  expect(tops).toBe(1);
  await a.click("[data-act=alignx]");
  await a.click("[data-act=group]");
  await a.keyboard.press("Escape");
  await a.locator(".it.sticky").first().click();
  await expect(a.locator("#ov .sb.thin")).toHaveCount(3); // one click selects the group
  await a.keyboard.press("Control+Shift+L");
  await a.keyboard.press("Delete");
  await expect(a.locator(".it.sticky")).toHaveCount(3);
  await a.click("[data-act=lock]");

  // draw a connector from A to C, then label it
  await a.keyboard.press("Escape");
  const [sa, , sc] = await a.locator(".it.sticky").all();
  const ba = await sa.boundingBox(), bc = await sc.boundingBox();
  await a.keyboard.press("l");
  await a.mouse.move(ba.x + ba.width / 2, ba.y + ba.height / 2);
  await a.mouse.down();
  await a.mouse.move(bc.x + bc.width / 2, bc.y + bc.height / 2, { steps: 8 });
  await a.mouse.up();
  await expect(a.locator("#links .hit")).toHaveCount(1);
  await a.keyboard.press("Enter");
  await a.keyboard.type("depends on");
  await a.keyboard.press("Enter");
  await expect(a.locator(".llab:not(.none)")).toHaveText("depends on");
});

test("export the board as PNG and SVG", async ({ browser }) => {
  const a = await person(browser, "Diego", errors);
  await open(a, board("export"));
  await a.click("#esample");
  await a.locator("#tgrid button", { hasText: "Retrospective" }).click();
  await expect(a.locator(".it.sticky")).toHaveCount(6);

  const [png] = await Promise.all([a.waitForEvent("download"), a.keyboard.press("Control+Shift+E")]);
  expect(png.suggestedFilename()).toMatch(/\.png$/);
  const pngBytes = await (await png.createReadStream()).toArray();
  expect(Buffer.concat(pngBytes).subarray(1, 4).toString()).toBe("PNG");

  await a.click("#mbtn");
  const [svg] = await Promise.all([a.waitForEvent("download"), a.click("[data-m=svg]")]);
  const text = Buffer.concat(await (await svg.createReadStream()).toArray()).toString();
  expect(text.startsWith("<svg")).toBe(true);
  expect(text).toContain("Went well");
  expect(text).toContain(">Shipped"); // sticky text is wrapped into lines
});

test("voting session and shared timer", async ({ browser }) => {
  const url = board("vote");
  const a = await person(browser, "Diego", errors), b = await person(browser, "Ana", errors);
  await open(a, url);
  await open(b, url);
  await sticky(a, 300, 400, "Alpha");
  await sticky(a, 600, 400, "Beta");
  await sticky(a, 900, 400, "Gamma");
  await a.keyboard.press("Escape");
  await expect(b.locator(".it.sticky")).toHaveCount(3);
  const centre = (page, t) => page.locator(".it.sticky", { hasText: t }).evaluate((e) => {
    const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2];
  });

  // A starts a vote on the whole board: 3 votes each, stacking allowed, with a 1 minute timer.
  await a.click("#vbtn");
  await a.fill("#vPer", "3");
  await a.check("#vMulti");
  await a.selectOption("#vTime", "60000");
  await a.click("#vGo");
  await expect(b.locator("#fac")).toContainText("3 of 3 votes left");
  await expect(b.locator("#fac .clock")).toHaveText(/^[01]:\d\d$/);

  // B puts two votes on Beta, takes one back with its dot, then adds it again. A votes Gamma.
  const [bx, by] = await centre(b, "Beta");
  await b.mouse.click(bx, by);
  await b.mouse.click(bx, by);
  await expect(b.locator("#ov .vb")).toHaveText("●●");
  await b.click("#ov .vb");
  await expect(b.locator("#ov .vb")).toHaveText("●");
  await b.mouse.click(bx, by);
  const [gx, gy] = await centre(a, "Gamma");
  await a.mouse.click(gx, gy);
  await expect(a.locator("#fac")).toContainText("2 voted");
  // Votes stay hidden until the end: A sees only its own dot, no counts.
  await expect(a.locator("#ov .vb")).toHaveCount(1);
  await expect(a.locator("#ov .vr")).toHaveCount(0);

  await a.click("#fac [data-f=end]");
  for (const p of [a, b]) {
    await expect(p.locator("#fac")).toContainText("3 votes from 2 people");
    await expect(p.locator("#ov .vr")).toHaveText(["2", "1"]);
  }
  await b.click("#fac [data-f=list]");
  await expect(b.locator("#facList button")).toHaveText(["2Beta", "1Gamma"]);
  await b.click("#fac [data-f=top]");
  await expect(b.locator("#toast")).toContainText("Selected 2 top items");

  // Timer: pause holds for everyone, +1 min syncs, stop clears it.
  await b.click("#fac [data-f=pause]");
  await expect(a.locator("#fac [data-f=resume]")).toBeVisible();
  const held = await a.textContent("#fac .clock");
  await a.waitForTimeout(1200);
  await expect(a.locator("#fac .clock")).toHaveText(held);
  await a.click("#fac [data-f=add]");
  const [m, sec] = held.split(":").map(Number);
  await expect(b.locator("#fac .clock")).toHaveText(`${m + 1}:${String(sec).padStart(2, "0")}`);
  await a.click("#fac [data-f=stop]");
  await a.click("#fac [data-f=close]");
  await expect(b.locator("#fac")).toBeHidden();

  // A timer started from the dialog survives a reload.
  await b.click("#tbtn");
  await b.click('#tPresets [data-tm="2"]');
  await expect(a.locator("#fac .clock")).toHaveText(/^[12]:\d\d$/);
  await a.reload();
  await expect(a.locator("#fac .clock")).toHaveText(/^[12]:\d\d$/);
});

test("presentation: frames as slides, present to everyone, bring everyone here", async ({ browser }) => {
  const url = board("present");
  const a = await person(browser, "Diego", errors), b = await person(browser, "Ana", errors);
  await open(a, url);
  await open(b, url);
  const frame = async (x1, y1, x2, y2) => {
    await a.keyboard.press("f");
    await a.mouse.move(x1, y1);
    await a.mouse.down();
    await a.mouse.move(x2, y2, { steps: 5 });
    await a.mouse.up();
    await a.keyboard.press("Escape");
  };
  // Reading order is rows, then left to right, whatever order the frames were drawn in.
  await frame(300, 420, 600, 620);
  await frame(550, 160, 850, 360);
  await frame(150, 150, 450, 350);
  await expect(b.locator(".it.frame")).toHaveCount(3);
  const bar = (p) => p.locator("#pbar");
  const presenting = (p) => p.evaluate(() => document.body.classList.contains("presenting"));

  // Presenting alone does not move anyone else.
  await a.keyboard.press("Shift+P");
  await expect(bar(a)).toContainText("1 / 3");
  await expect(bar(a)).toContainText("Frame 3"); // top-left frame was drawn third
  await a.keyboard.press("ArrowRight");
  await expect(bar(a)).toContainText("2 / 3");
  expect(await presenting(b)).toBe(false);

  // Present to everyone: B follows slide changes, can leave, rejoin, and rejoins after a reload.
  await a.click("#pbar [data-p=all]");
  await expect(bar(b)).toContainText("Following Diego");
  await expect(bar(b)).toContainText("2 / 3");
  await a.keyboard.press("ArrowRight");
  await expect(bar(b)).toContainText("3 / 3");
  await b.mouse.move(400, 300);
  await b.mouse.wheel(0, 200);
  await expect(bar(b)).toContainText("Rejoin");
  expect(await presenting(b)).toBe(false);
  await b.click("#pbar [data-p=join]");
  await expect(bar(b)).toContainText("3 / 3");
  await b.reload();
  await expect(bar(b)).toContainText("Following Diego");
  await expect(bar(b)).toContainText("3 / 3");

  // Ending it releases everyone.
  await a.keyboard.press("Escape");
  await expect(bar(b)).toBeHidden();
  expect(await presenting(b)).toBe(false);

  // Bring everyone to me: B's view centres on what A is looking at.
  await a.mouse.move(640, 400);
  await a.keyboard.down("Control");
  await a.mouse.wheel(0, -300);
  await a.keyboard.up("Control");
  await a.click("#mbtn");
  await a.click("[data-m=summon]");
  await expect(b.locator("#toast")).toContainText("Diego brought everyone to their view");
  const centre = (p) => p.evaluate(() => {
    const t = getComputedStyle(document.querySelector("#world")).transform.match(/-?[\d.]+/g).map(Number);
    return [(innerWidth / 2 - t[4]) / t[0], (innerHeight / 2 - t[5]) / t[0]];
  });
  // B glides there; wait for the animation to settle rather than a fixed time (CI runners are slow)
  const ca = await centre(a);
  await expect.poll(async () => {
    const cb = await centre(b);
    return Math.max(Math.abs(ca[0] - cb[0]), Math.abs(ca[1] - cb[1]));
  }, { timeout: 5000 }).toBeLessThan(2);

  // If the presenter drops off, the presentation ends for everyone.
  await a.keyboard.press("Shift+P");
  await a.click("#pbar [data-p=all]");
  await expect(bar(b)).toContainText("Following Diego");
  await a.context().close();
  await expect(bar(b)).toBeHidden();
});

test("mentions: picker, live nudge, email to allowed domains, inbox and deep link", async ({ browser, request }) => {
  const url = board("mention");
  const tag = Date.now().toString(36).slice(-5);
  const as = async (name, email) => {
    const p = await person(browser, name, errors);
    await p.addInitScript((e) => localStorage.setItem("expanse-email", e), email);
    return p;
  };
  const a = await as(`Diego ${tag}`, `diego${tag}@example.com`), b = await as(`Ana ${tag}`, `ana${tag}@example.com`);
  await open(a, url);
  await open(b, url);
  const mail = async () => (await (await request.get("/api/dev/outbox")).json()).mail.filter((m) => m.to.includes(tag));

  // The picker completes "@An" to Ana's full name; Ana gets a live nudge and an email.
  await a.keyboard.press("n");
  await a.mouse.click(400, 400);
  await a.keyboard.type("Ask @An");
  await expect(a.locator("#mpick")).toContainText(`ana${tag}@example.com`);
  await a.keyboard.press("Enter");
  await a.keyboard.type("about pricing");
  await a.keyboard.press("Escape");
  await expect(a.locator(".it.sticky")).toHaveText(`Ask @Ana ${tag} about pricing`);
  await expect(b.locator("#toast")).toContainText(`Diego ${tag} mentioned you`);
  await expect.poll(async () => (await mail()).map((m) => m.to)).toEqual([`ana${tag}@example.com`]);
  expect((await mail())[0].body).toContain("#i=");

  // Editing the same sticky again does not notify twice.
  await a.locator(".it.sticky").dblclick();
  await a.keyboard.press("End");
  await a.keyboard.type(" today");
  await a.keyboard.press("Escape");
  await a.waitForTimeout(500);
  expect((await mail()).length).toBe(1);

  // A second teammate called just "Diego": mentioning "Diego <tag>" must not reach them.
  const other = await as("Diego", `plaindiego${tag}@example.com`);
  await open(other, url);
  await other.close();

  // A comment reply mentions Diego back, and the name is highlighted in the thread.
  await b.keyboard.press("c");
  await b.mouse.click(800, 300);
  await b.keyboard.type("@Die");
  await expect(b.locator("#mpick")).toBeVisible();
  await b.keyboard.press("Tab");
  await b.keyboard.type("thanks, on it");
  await b.keyboard.press("Enter");
  await expect(b.locator("#thList .mnt")).toHaveText(`@Diego ${tag}`);
  await expect(a.locator("#toast")).toContainText(`Ana ${tag} mentioned you in a comment`);
  await expect.poll(async () => (await mail()).length).toBe(2);
  expect((await mail()).some((m) => m.to.startsWith("plaindiego"))).toBe(false);

  // Anyone can be mentioned by email; email only goes to allowed domains, the inbox gets it regardless.
  await a.keyboard.press("Escape");
  await a.keyboard.press("n");
  await a.mouse.click(400, 650);
  await a.keyboard.type(`cc @zoe${tag}@other.org please`);
  await a.keyboard.press("Escape");
  await expect.poll(async () => (await (await request.get(`/api/inbox?email=zoe${tag}@other.org`)).json()).unread).toBe(1);
  expect((await mail()).some((m) => m.to.includes("other.org"))).toBe(false);

  // Ana's inbox on the home page; opening it lands on the sticky and marks it read.
  const home = await b.context().newPage();
  await home.goto("/");
  await expect(home.locator("#iCount")).toHaveText("1");
  await expect(home.locator("#iList .mn")).toContainText(`Diego ${tag} mentioned you`);
  await home.locator("#iList .mn").click();
  await expect(home.locator("#net")).toContainText("Live");
  await expect(home.locator("#ctx")).toBeVisible(); // the mentioned sticky is selected
  await home.goto("/");
  await expect(home.locator("#iList .mn")).toBeVisible();
  await expect(home.locator("#iCount")).toBeHidden();
});

test("change stamps: who changed an item, and what changed since your last visit", async ({ browser }) => {
  const url = board("stamps");
  const id = url.split("/").pop();
  const a = await person(browser, "Diego", errors);
  await a.addInitScript(() => localStorage.setItem("expanse-email", "diego@example.com"));
  await open(a, url);
  await sticky(a, 400, 400, "One");
  await expect(a.locator("#ctx .stamp")).toHaveText(/^Added by you/);

  // Ana was last here an hour ago.
  const b = await person(browser, "Ana", errors);
  await b.addInitScript((k) => {
    if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); localStorage.setItem(k, String(Date.now() - 3_600_000)); }
  }, "expanse-seen:" + id);

  // Meanwhile Diego adds one more and deletes a third.
  await a.keyboard.press("Escape");
  await sticky(a, 700, 400, "Two");
  await a.keyboard.press("Escape");
  await sticky(a, 700, 650, "Three");
  await a.keyboard.press("Escape");
  await a.locator(".it.sticky", { hasText: "Three" }).click();
  await a.keyboard.press("Delete");
  await expect(a.locator(".it.sticky")).toHaveCount(2);

  await open(b, url);
  await expect(b.locator("#since")).toContainText("2 items changed, 1 removed since you were here");
  await expect(b.locator("#since")).toContainText("by Diego");
  await b.click("#since [data-s=show]");
  await expect(b.locator("#since")).toBeHidden();
  await b.keyboard.press("Escape");
  await b.locator(".it.sticky", { hasText: "Two" }).click();
  await expect(b.locator("#ctx .stamp")).toHaveText(/^Added by Diego/);
  await b.reload();
  await expect(b.locator("#net")).toContainText("Live");
  await b.waitForTimeout(500);
  await expect(b.locator("#since")).toBeHidden();

  // Ana edits Two: its stamp moves to her, for Diego too. Stamps never enter undo history.
  await b.locator(".it.sticky", { hasText: "Two" }).dblclick();
  await b.keyboard.press("End");
  await b.keyboard.type(" more");
  await b.keyboard.press("Escape");
  await a.locator(".it.sticky", { hasText: "Two more" }).click();
  await expect(a.locator("#ctx .stamp")).toHaveText(/^Edited by Ana/);
  await a.keyboard.press("Escape");
  await a.keyboard.press("Control+z"); // Diego's last action was the delete: undo brings Three back
  await expect(a.locator(".it.sticky", { hasText: "Three" })).toHaveCount(1);
});

test("Claude: switch per board, cluster into themes, catch me up", async ({ browser }) => {
  // The test server runs with AI_MOCK=1: answers are simulated, everything else is real.
  const url = board("claude");
  const id = url.split("/").pop();
  const a = await person(browser, "Diego", errors), b = await person(browser, "Ana", errors);
  await open(a, url);
  await open(b, url);
  await sticky(a, 300, 300, "Faster onboarding");
  await a.keyboard.press("Escape");
  await sticky(a, 540, 300, "Clearer pricing");
  await a.keyboard.press("Escape");
  await sticky(a, 300, 540, "Fewer clicks");
  await a.keyboard.press("Escape");

  // Off by default: no Claude actions in the menu, and the API refuses.
  await a.click("#mbtn");
  await expect(a.locator("#menu [data-m=claude]")).toBeVisible();
  await expect(a.locator("#menu [data-m=catchup]")).toBeHidden();
  await a.keyboard.press("Escape");
  const off = await a.request.post(`/api/board/${id}/ai/cluster`, { data: { name: "Diego" } });
  expect(off.status()).toBe(403);

  // Switch it on; everyone on the board hears about it.
  await a.click("#mbtn");
  await a.click("#menu [data-m=claude]");
  await expect(a.locator("#aiState")).toContainText("of your 50 Claude actions today");
  await a.check("#aiOn");
  await expect(b.locator("#toast")).toContainText("Diego switched Claude on");
  await a.click("#aiX");

  // Cluster the selection: frames appear for everyone, the notes are stamped "Claude", one undo reverts it all.
  await a.mouse.click(1000, 700);
  await a.keyboard.press("Control+a");
  await a.click("#ctx [data-act=cluster]");
  await expect(a.locator(".it.frame")).toHaveCount(1);
  await expect(a.locator(".it.frame")).toContainText("First theme");
  await expect(b.locator(".it.frame")).toHaveCount(1);
  await a.keyboard.press("Escape");
  await a.locator(".it.sticky", { hasText: "Fewer clicks" }).click();
  await expect(a.locator("#ctx .stamp")).toHaveText(/^Edited by Claude/);
  await a.keyboard.press("Escape");
  await a.keyboard.press("Control+z");
  await expect(a.locator(".it.frame")).toHaveCount(0);
  await expect(b.locator(".it.frame")).toHaveCount(0);

  // Catch me up: a brief whose points select what they are about.
  await b.click("#mbtn");
  await b.click("#menu [data-m=catchup]");
  await expect(b.locator("#brief")).toBeVisible();
  await expect(b.locator("#bHead")).toContainText("updates from");
  await b.locator("#bList button:not([disabled])").first().click();
  await expect(b.locator("#ctx")).toBeVisible(); // the point's items are now selected

  // The usage dialog counts the two actions.
  const st = await (await a.request.get(`/api/board/${id}/ai?name=Diego&vk=x`)).json();
  expect(st.on).toBe(true);
  expect(st.month.n).toBe(2);

  // Switching off hides Claude's tools again.
  await a.click("#mbtn");
  await a.click("#menu [data-m=claude]");
  await a.uncheck("#aiOn");
  await a.click("#aiX");
  await a.keyboard.press("Control+a");
  await expect(a.locator("#ctx")).toBeVisible();
  await expect(a.locator("#ctx [data-act=cluster]")).toHaveCount(0);
});

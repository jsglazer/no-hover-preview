// Exercises bootstrap.js against a fake reader that mirrors the real one's _updateState flow and popup DOM.
import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const P = "extensions.zotero.nohoverpreview.";
const prefs = { [P + "enabled"]: true, [P + "block.internalLink"]: true, [P + "block.citation"]: false, [P + "block.reference"]: true, [P + "block.footnote"]: true, [P + "override.key"]: "none" };

const notices = []; // missing-hook notices shown
const ctx = {
  Zotero: { version: "10.0.9", Prefs: { get: (k) => prefs[k], set: (k, v) => (prefs[k] = v) }, ProgressWindow: class { changeHeadline() {} addDescription(text) { notices.push(text); } show() {} }, debug: () => {}, Reader: { _readers: [] } },
  // waiveXrays maps a fake "Xray" wrapper ({__waived: obj}) to the underlying object, like Firefox's distinct wrappers for one window
  Components: { utils: { exportFunction: (f) => f, waiveXrays: (o) => (o && o.__waived) || o } },
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL("../addon/bootstrap.js", import.meta.url), "utf8"), ctx);
const fn = (name) => vm.runInContext(name, ctx);

// --- fakes ---
function fakeWindow() {
  const listeners = {};
  return {
    listeners,
    addEventListener: (t, f) => ((listeners[t] ||= []).push(f)),
    removeEventListener: (t, f) => (listeners[t] = (listeners[t] || []).filter((x) => x !== f)),
    fire(t, e) { for (const f of listeners[t] || []) f(e); },
    MutationObserver: class { constructor(cb) { fakeWindow.moCallback = cb; } observe() {} disconnect() {} },
  };
}
const classes = new Set();
const popups = new Set(); // CSS classes of popups currently in the DOM
let styleEl = null;
const iframeWin = fakeWindow();
const doc = {
  defaultView: iframeWin,
  documentElement: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) } },
  head: { appendChild: (el) => (styleEl = el) },
  body: {},
  getElementById: (id) => (styleEl && styleEl.id === id ? styleEl : null),
  createElement: () => ({ remove() { styleEl = null; } }),
  querySelector: (sel) => (sel.split(",").some((s) => popups.has(s.slice(1))) ? {} : null),
};
iframeWin.document = doc;
const chromeWin = fakeWindow();

// Fake views: navigate on the prototype (as in the real classes), PDF-style _onOpenLink, DOM-style _options.onOpenLink
const calls = [];
class FakeView {
  constructor(win) { this._iframeWindow = win; this._onOpenLink = (url) => calls.push("pdf-open:" + url); this._options = { onOpenLink: (url) => calls.push("dom-open:" + url) }; }
  navigate(loc) { calls.push("nav:" + loc); }
}
const viewWin = fakeWindow();
viewWin.event = undefined;
// The event's target reaches the plugin through an Xray, so its defaultView is a *different wrapper* of viewWin (the bug in 1.0.2)
const viewDoc = { defaultView: { __waived: viewWin } };
class InternalReader {
  constructor() { this._state = {}; this._primaryView = new FakeView(viewWin); }
  _updateState(s) { this._state = { ...this._state, ...s }; }
  _createView() { return new FakeView(viewWin); }
}
const reader = { _internalReader: new InternalReader(), _iframeWindow: iframeWin, _window: chromeWin, _instanceID: "t" };
ctx.Zotero.Reader._readers.push(reader);
fn("patchReader")(reader);
const ir = reader._internalReader;
assert.deepEqual(notices, [], "no notice when every reader hook is present");

// --- mode 1: no override key -> drop at state level ---
ir._updateState({ primaryViewOverlayPopup: { type: "internal-link" } });
assert.equal(ir._state.primaryViewOverlayPopup, null, "internal-link dropped");
ir._updateState({ secondaryViewOverlayPopup: { type: "reference" } });
assert.equal(ir._state.secondaryViewOverlayPopup, null, "reference dropped in split view");
ir._updateState({ primaryViewOverlayPopup: { type: "citation" } });
assert.equal(ir._state.primaryViewOverlayPopup.type, "citation", "citation allowed when its pref is off");
ir._updateState({ primaryViewOverlayPopup: { type: "external-link" } });
assert.equal(ir._state.primaryViewOverlayPopup.type, "external-link", "unlisted types untouched");
ir._updateState({ annotations: [1] });
assert.deepEqual(ir._state.annotations, [1], "other state passes through");
assert.match(styleEl.textContent, /:root:not\(\.nhp-reveal\) \.preview-popup\{display:none/, "CSS hides blocked classes");
assert.doesNotMatch(styleEl.textContent, /citation-popup/, "CSS skips allowed types");

// --- mode 2: override key -> popups pass through, CSS hides, key reveals ---
prefs[P + "override.key"] = "alt";
fn("onPrefChange")();
ir._updateState({ primaryViewOverlayPopup: { type: "internal-link" } });
assert.equal(ir._state.primaryViewOverlayPopup.type, "internal-link", "with override, popup reaches the reader (hidden by CSS)");
popups.add("preview-popup");
assert.equal(classes.has("nhp-reveal"), false, "hidden until key pressed");
chromeWin.fire("keydown", { key: "Alt" });
assert.equal(classes.has("nhp-reveal"), true, "Alt down reveals");
chromeWin.fire("keyup", { key: "Alt" });
assert.equal(classes.has("nhp-reveal"), true, "stays revealed after release while the popup is open");
popups.delete("preview-popup");
fakeWindow.moCallback();
assert.equal(classes.has("nhp-reveal"), false, "reveal clears once Zotero closes the popup");
popups.add("preview-popup");
fakeWindow.moCallback();
assert.equal(classes.has("nhp-reveal"), false, "next hover stays hidden");
chromeWin.fire("keydown", { key: "Shift" });
assert.equal(classes.has("nhp-reveal"), false, "other keys ignored");
chromeWin.fire("mousemove", { altKey: true });
assert.equal(classes.has("nhp-reveal"), true, "mousemove with altKey syncs held state");
chromeWin.fire("blur", {});
chromeWin.fire("mousemove", { altKey: false });
popups.delete("preview-popup");
fakeWindow.moCallback();
assert.equal(classes.has("nhp-reveal"), false, "blur / mousemove resets held state");

// direct swap after release: Zotero replaces link A's popup with link B's in one state update, so the DOM always holds a popup
const linkA = { pageIndex: 0 }, linkB = { pageIndex: 0 };
const hover = (position, type = "internal-link", key = "primaryViewOverlayPopup") => ir._updateState({ [key]: { type, position } });
const tap = () => { chromeWin.fire("keydown", { key: "Alt" }); chromeWin.fire("keyup", { key: "Alt" }); };
popups.add("preview-popup");
hover(linkA);
tap();
hover(linkA);
fakeWindow.moCallback();
assert.equal(classes.has("nhp-reveal"), true, "same link re-sent as a new popup object stays revealed");
ir._updateState({ annotations: [2] });
assert.equal(classes.has("nhp-reveal"), true, "unrelated state updates keep the reveal");
hover(linkB);
assert.equal(classes.has("nhp-reveal"), false, "direct A->B swap after release hides B");
tap();
hover(linkB, "reference", "secondaryViewOverlayPopup");
assert.equal(classes.has("nhp-reveal"), false, "a popup opening in the other split pane is not revealed");
chromeWin.fire("keydown", { key: "Alt" });
hover(linkA);
assert.equal(classes.has("nhp-reveal"), true, "swap while the key is held stays revealed");
chromeWin.fire("keyup", { key: "Alt" });
const anchor = {};
ir._updateState({ primaryViewOverlayPopup: { type: "footnote", ref: anchor } });
tap();
ir._updateState({ primaryViewOverlayPopup: { type: "footnote", ref: { __waived: anchor } } });
assert.equal(classes.has("nhp-reveal"), true, "same EPUB anchor through another wrapper stays revealed");
ir._updateState({ primaryViewOverlayPopup: { type: "footnote", ref: {} } });
assert.equal(classes.has("nhp-reveal"), false, "another EPUB anchor hides");
popups.delete("preview-popup");

// --- navigation block ---
Object.assign(prefs, { [P + "nav.enabled"]: true, [P + "nav.internal"]: true, [P + "nav.external"]: true, [P + "nav.key"]: "shift" });
const view = ir._primaryView;
const click = (extra = {}) => ({ type: "pointerup", target: { ownerDocument: viewDoc }, shiftKey: false, ...extra });
iframeWin.event = click();
view.navigate("p5"); view._onOpenLink("http://a"); view._options.onOpenLink("http://b");
assert.deepEqual(calls, [], "plain click in the page: internal + web navigation blocked");
iframeWin.event = click({ shiftKey: true });
view.navigate("p5"); view._onOpenLink("http://a");
assert.deepEqual(calls, ["nav:p5", "pdf-open:http://a"], "shift-click follows the link");
calls.length = 0;
iframeWin.event = { type: "click", target: { ownerDocument: doc } };
view.navigate("outline");
assert.deepEqual(calls, ["nav:outline"], "clicks in the sidebar (reader doc) still navigate");
calls.length = 0;
iframeWin.event = undefined;
view.navigate("back");
assert.deepEqual(calls, ["nav:back"], "programmatic / keyboard navigation unaffected");
calls.length = 0;
viewWin.event = click(); // event exposed on the view window instead
view.navigate("p6");
assert.deepEqual(calls, [], "detects the click via the view window too");
viewWin.event = undefined;
// signal 2: no window.event at all, only our own capture listener on the page window
iframeWin.event = undefined;
viewWin.fire("pointerdown", {});
viewWin.fire("pointerup", { shiftKey: false });
view.navigate("p6b");
assert.deepEqual(calls, [], "recorded plain click blocks even without window.event");
viewWin.fire("pointerdown", {});
viewWin.fire("pointerup", { shiftKey: true });
view.navigate("p6c");
assert.deepEqual(calls, ["nav:p6c"], "recorded shift-click follows");
calls.length = 0;
viewWin.fire("pointerdown", {});
view.navigate("p6d");
assert.deepEqual(calls, ["nav:p6d"], "pointerdown clears the recorded click");
calls.length = 0;
prefs[P + "nav.external"] = false;
iframeWin.event = click();
view._onOpenLink("http://c"); view.navigate("p7");
assert.deepEqual(calls, ["pdf-open:http://c"], "per-kind toggle: web links allowed, internal still blocked");
calls.length = 0;
prefs[P + "nav.enabled"] = false;
view.navigate("p8");
assert.deepEqual(calls, ["nav:p8"], "block navigation off");
calls.length = 0;
prefs[P + "nav.enabled"] = true;
const split = (ir._secondaryView = ir._createView(false)); // the real reader stores it here
split.navigate("p9");
assert.deepEqual(calls, [], "views created later (split view) are wrapped too");
iframeWin.event = undefined;

// --- master switch off ---
prefs[P + "enabled"] = false;
fn("onPrefChange")();
assert.equal(styleEl.textContent, "", "master off: no hiding CSS");
prefs[P + "override.key"] = "none";
ir._updateState({ primaryViewOverlayPopup: { type: "internal-link" } });
assert.equal(ir._state.primaryViewOverlayPopup.type, "internal-link", "master off lets everything through");

// --- shutdown ---
fn("shutdown")();
assert.equal(Object.hasOwn(ir, "_updateState"), false, "shutdown restores prototype method");
assert.equal(Object.hasOwn(ir, "_createView"), false, "shutdown restores _createView");
assert.equal(Object.hasOwn(view, "navigate"), false, "shutdown unwraps view.navigate");
assert.equal((viewWin.listeners.pointerup || []).length, 0, "shutdown removes page-window click listeners");
iframeWin.event = click();
view._onOpenLink("http://d");
assert.deepEqual(calls, ["pdf-open:http://d"], "shutdown restores _onOpenLink");
assert.equal(styleEl, null, "shutdown removes stylesheet");
assert.equal((chromeWin.listeners.keydown || []).length, 0, "shutdown removes key listeners");

// --- missing reader hooks -> one notice per Zotero version ---
const broken = (internal) => ({ _internalReader: internal, _iframeWindow: iframeWin, _window: chromeWin });
const noticeFor = (internal) => {
  notices.length = 0;
  prefs[P + "warnedZoteroVersion"] = "";
  fn("patchReader")(broken(internal));
  return notices.join("\n");
};
const without = (name) => Object.assign(new InternalReader(), { [name]: undefined });
assert.match(noticeFor(undefined), /Missing: _internalReader/, "missing _internalReader reported");
assert.match(noticeFor(without("_createView")), /Missing: _createView/, "missing _createView reported");
assert.match(noticeFor(without("_primaryView")), /Missing: _primaryView/, "missing views reported");
const noNav = new InternalReader();
noNav._primaryView.navigate = undefined;
assert.match(noticeFor(noNav), /Missing: view\.navigate/, "missing view.navigate reported");
const noOpen = new InternalReader();
noOpen._primaryView._onOpenLink = noOpen._primaryView._options = undefined;
assert.match(noticeFor(noOpen), /Missing: view\.onOpenLink/, "missing open-link hook reported");
const noUpdate = without("_updateState");
assert.match(noticeFor(noUpdate), /Missing: _updateState/, "missing _updateState reported");
assert.equal(Object.hasOwn(noUpdate._primaryView, "navigate"), true, "navigation block still installed without _updateState");
fn("patchReader")(broken(undefined));
assert.equal(notices.length, 1, "no second notice on the same Zotero version");
ctx.Zotero.version = "11.0";
fn("patchReader")(broken(undefined));
assert.equal(notices.length, 2, "a new Zotero version warns again");
notices.length = 0;
prefs[P + "warnedZoteroVersion"] = "";
fn("patchReader")({ _internalReader: undefined, _iframeWindow: null });
assert.deepEqual(notices, [], "a closed reader is not reported");

// --- declared compatibility ---
const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const testedMajor = read("../README.md").match(/Tested against Zotero (\d+)\./)[1];
assert.equal(JSON.parse(read("../addon/manifest.json")).applications.zotero.strict_max_version, testedMajor + ".*", "strict_max_version stops at the major the README says was tested");
console.log("all tests passed");

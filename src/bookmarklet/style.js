// Panel styles. They live inside a Shadow DOM, so the page's CSS cannot change them.
export const STYLE = `
:host { all: initial; }
* { box-sizing: border-box; font-family: system-ui, -apple-system, "Noto Sans TC", sans-serif; }
.panel {
  background: #fff; color: #1a1a1a; font-size: 16px; line-height: 1.45;
  border-radius: 16px 16px 0 0; box-shadow: 0 -4px 24px rgba(0,0,0,.25);
  max-height: 80vh; display: flex; flex-direction: column;
  max-width: 640px; margin: 0 auto;
}
.head { display: flex; align-items: center; gap: 8px; padding: 12px 12px 8px 16px; border-bottom: 1px solid #eee; }
.title { flex: 1; font-weight: 700; font-size: 17px; }
.body { padding: 12px 16px 20px; overflow-y: auto; -webkit-overflow-scrolling: touch; }
button { font: inherit; cursor: pointer; }
.icon { border: 0; background: #f2f2f2; border-radius: 50%; width: 36px; height: 36px; font-size: 22px; line-height: 1; color: #333; }
.btn { white-space: nowrap; flex: none; border: 1px solid #ccc; background: #fff; color: #1a1a1a; border-radius: 10px; padding: 10px 16px; min-height: 44px; }
a.btn { display: flex; align-items: center; justify-content: center; text-decoration: none; }
.btn.primary { background: #1a73e8; border-color: #1a73e8; color: #fff; width: 100%; margin-top: 12px; font-weight: 600; }
.row { display: flex; gap: 8px; margin-top: 12px; align-items: center; }
.row .btn.primary { margin-top: 0; flex: 1; width: auto; }
.list { display: flex; flex-direction: column; gap: 8px; }
.item {
  display: grid; grid-template-columns: auto 1fr; grid-template-rows: auto auto; column-gap: 10px;
  text-align: left; border: 1px solid #ddd; background: #fafafa; border-radius: 12px; padding: 10px 12px; color: inherit;
}
.item .tag { grid-row: span 2; align-self: center; }
.item .name { font-weight: 600; word-break: break-all; }
.item .host { color: #666; font-size: 13px; word-break: break-all; }
.tag { font-size: 12px; font-weight: 700; padding: 3px 8px; border-radius: 6px; color: #fff; background: #7b1fa2; }
.tag.file { background: #00897b; }
.choice { display: flex; align-items: center; gap: 10px; border: 1px solid #ddd; border-radius: 12px; padding: 12px; flex-wrap: wrap; }
.choice input { width: 20px; height: 20px; margin: 0; }
.choice small { color: #666; width: 100%; padding-left: 30px; font-size: 12px; word-break: break-all; }
.check { display: flex; gap: 10px; align-items: flex-start; margin-top: 12px; }
.check input { width: 20px; height: 20px; margin: 2px 0 0; flex: none; }
.field { margin-top: 12px; display: flex; flex-direction: column; gap: 6px; }
.field > span { font-weight: 600; }
select, .url { font: inherit; padding: 10px; border: 1px solid #ccc; border-radius: 10px; min-height: 44px; background: #fff; color: inherit; width: 100%; }
.row .url { flex: 1; }
.facts { display: grid; grid-template-columns: auto 1fr; gap: 6px 14px; margin: 0; }
.facts dt { color: #666; }
.facts dd { margin: 0; font-weight: 600; word-break: break-all; }
.hint { color: #555; font-size: 14px; }
.warn { background: #fff4e5; color: #8a4b00; border-radius: 10px; padding: 10px; font-size: 14px; }
.error { background: #fdecea; color: #b3261e; border-radius: 10px; padding: 10px; }
.bar { height: 10px; background: #eee; border-radius: 6px; overflow: hidden; margin-top: 4px; }
.bar-fill { height: 100%; width: 0; background: #1a73e8; transition: width .3s; }
.bar-fill.indeterminate { width: 35%; animation: slide 1.2s infinite ease-in-out; }
@keyframes slide { from { margin-left: -35%; } to { margin-left: 100%; } }
.stats { font-variant-numeric: tabular-nums; font-weight: 600; }
.log { margin-top: 12px; font-size: 13px; color: #8a4b00; }
.log p { margin: 4px 0; }
.file { display: flex; flex-direction: column; gap: 6px; border: 1px solid #ddd; border-radius: 12px; padding: 10px 12px; margin: 10px 0; }
.file .name { word-break: break-all; font-weight: 600; }
.file .btn.primary { margin-top: 0; }
.file .btn.share { width: 100%; }
.frames { margin-top: 12px; }
.frame-link { display: block; color: #1a73e8; word-break: break-all; margin: 6px 0; }
@media (prefers-color-scheme: dark) {
  .panel { background: #1f1f1f; color: #eee; }
  .head { border-color: #333; }
  .icon { background: #333; color: #eee; }
  .btn { background: #2a2a2a; color: #eee; border-color: #444; }
  .item, .choice, .file { background: #262626; border-color: #3a3a3a; }
  .item .host, .facts dt, .hint, .choice small { color: #aaa; }
  select, .url { background: #2a2a2a; border-color: #444; }
  .bar { background: #333; }
}
`;

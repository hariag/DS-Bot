export const PLANE_BOARD_LAYOUTS_CSS = `
.bt-plane-work-layout {
  container: plane-work / inline-size;
  min-inline-size: 0;
  --bt-plane-layout-ink: var(--dsw-alias-label-primary, var(--bt-ink));
  --bt-plane-layout-muted: var(--dsw-alias-label-secondary, var(--bt-ink-2));
  --bt-plane-layout-stroke: var(--dsw-alias-border-l2, var(--bt-line));
  --bt-plane-layout-surface: var(--dsw-alias-bg-layer-2, var(--bt-card));
  --bt-plane-layout-module: var(--dsw-alias-bg-module-platform, var(--bt-sidebar));
  --bt-plane-layout-hover: var(--dsw-alias-button-ghost-active-fill, var(--bt-hover));
  --bt-plane-layout-accent: var(--dsw-alias-state-business-primary, var(--bt-accent));
  --bt-plane-layout-control: 28px;
  --bt-plane-layout-control-radius: var(--dsw-radius-sm, 8px);
  color: var(--bt-plane-layout-ink);
  font-size: 13px;
  line-height: 18px;
}
.bt-plane-work-layout small, .bt-plane-work-muted {
  display: block;
  margin: 0;
  color: var(--bt-plane-layout-muted);
  font-size: 12px;
  line-height: 16px;
  overflow-wrap: anywhere;
}
.bt-plane-work-heading {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 0;
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.bt-plane-work-count {
  flex: none;
  color: var(--bt-plane-layout-muted);
  font-variant-numeric: tabular-nums;
  font-weight: 400;
}
.bt-plane-work-layout :is(.bt-plane-work-link, .bt-plane-work-card, .bt-plane-work-event, .bt-plane-work-action, .bt-plane-work-scroll, .bt-plane-work-kanban):focus-visible,
.bt-plane-work-layout .bt-plane-work-scale button:focus-visible {
  outline: 2px solid var(--bt-plane-layout-accent);
  outline-offset: 2px;
}
.bt-plane-work-list, .bt-plane-work-table-surface, .bt-plane-work-calendar-grid, .bt-plane-work-timeline-chart {
  box-sizing: border-box;
  min-inline-size: 0;
  border: .5px solid var(--bt-plane-layout-stroke);
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--bt-plane-layout-surface);
}
.bt-plane-work-list { list-style: none; padding: 0; margin: 0; }
.bt-plane-work-list-item {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
  padding: 10px 12px;
}
.bt-plane-work-list-item + .bt-plane-work-list-item { border-block-start: .5px solid var(--bt-plane-layout-stroke); }
.bt-plane-work-list-copy { flex: 1 1 160px; min-inline-size: min(100%, 120px); }
.bt-plane-work-list-copy strong, .bt-plane-work-card strong {
  display: block;
  margin-block-end: 4px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.bt-plane-work-kanban, .bt-plane-work-scroll {
  max-inline-size: 100%;
  min-inline-size: 0;
  overflow-x: auto;
  overscroll-behavior-inline: contain;
  padding: 4px;
  scrollbar-width: thin;
  scrollbar-color: var(--dsw-alias-scrollbar-bg-l1, var(--bt-line-2)) transparent;
}
.bt-plane-work-kanban {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(min(100%, 224px), 1fr);
  align-items: start;
  gap: 12px;
}
.bt-plane-work-column, .bt-plane-work-unscheduled {
  box-sizing: border-box;
  min-inline-size: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: .5px solid var(--bt-plane-layout-stroke);
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--bt-plane-layout-module);
}
.bt-plane-work-card {
  box-sizing: border-box;
  min-inline-size: 0;
  min-block-size: var(--bt-plane-layout-control);
  display: block;
  inline-size: 100%;
  padding: 10px 12px;
  border: .5px solid var(--bt-plane-layout-stroke);
  border-radius: var(--dsw-radius-xl, 20px);
  background: var(--bt-plane-layout-surface);
  text-align: start;
  color: inherit;
  font: inherit;
  cursor: pointer;
  touch-action: manipulation;
}
.bt-plane-work-table-surface { min-inline-size: 616px; overflow: clip; }
.bt-plane-work-table {
  inline-size: 100%;
  table-layout: fixed;
  border-spacing: 0;
  border: 0;
  font: inherit;
}
.bt-plane-work-table th, .bt-plane-work-table td {
  box-sizing: border-box;
  padding: 8px 12px;
  text-align: start;
  vertical-align: top;
  border-block-end: .5px solid var(--bt-plane-layout-stroke);
  overflow-wrap: anywhere;
}
.bt-plane-work-table th:first-child { inline-size: 36%; }
.bt-plane-work-table th {
  background: var(--bt-plane-layout-module);
  font-weight: 500;
}
.bt-plane-work-table tr:last-child td { border-block-end: 0; }
.bt-plane-work-table td:first-child { padding-inline-start: 6px; }
.bt-plane-work-table td:first-child small { padding-inline-start: 6px; }
.bt-plane-work-link {
  box-sizing: border-box;
  display: inline-block;
  max-inline-size: 100%;
  min-inline-size: var(--bt-plane-layout-control);
  min-block-size: var(--bt-plane-layout-control);
  padding: 4px 6px;
  border: 0;
  border-radius: var(--bt-plane-layout-control-radius);
  background: none;
  color: inherit;
  text-align: start;
  font: inherit;
  font-weight: 500;
  overflow-wrap: anywhere;
  cursor: pointer;
  touch-action: manipulation;
}
.bt-plane-work-unscheduled-items {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  list-style: none;
  padding: 0;
  margin: 0;
}
.bt-plane-work-unscheduled-items > li { min-inline-size: 0; max-inline-size: 100%; }
.bt-plane-work-calendar, .bt-plane-work-timeline {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-inline-size: 0;
}
.bt-plane-work-toolbar, .bt-plane-work-actions, .bt-plane-work-period {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  min-inline-size: 0;
  gap: 8px;
}
.bt-plane-work-toolbar { justify-content: space-between; gap: 8px 16px; }
.bt-plane-work-period { align-items: baseline; }
.bt-plane-work-period-title {
  font-size: 15px;
  line-height: 20px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.bt-plane-work-layout .bt-plane-work-action.bt-soft {
  min-inline-size: var(--bt-plane-layout-control);
  min-block-size: var(--bt-plane-layout-control);
  max-inline-size: 100%;
  height: auto;
  padding: 4px 8px;
  gap: 4px;
  border: .5px solid var(--bt-plane-layout-stroke);
  border-radius: var(--bt-plane-layout-control-radius);
  background: var(--bt-plane-layout-surface);
  color: inherit;
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
  white-space: normal;
  overflow-wrap: anywhere;
}
.bt-plane-work-action > svg { flex: none; inline-size: 14px; block-size: 14px; }
.bt-plane-work-layout .bt-plane-work-scale.bt-seg {
  gap: 0;
  padding: 4px;
  border-radius: var(--dsw-radius-md, 12px);
}
.bt-plane-work-layout .bt-plane-work-scale.bt-seg button {
  box-sizing: border-box;
  min-inline-size: var(--bt-plane-layout-control);
  min-block-size: var(--bt-plane-layout-control);
  padding: 4px 8px;
  border-radius: var(--bt-plane-layout-control-radius);
  line-height: 18px;
  font-weight: 500;
}
.bt-plane-work-layout .bt-plane-work-scale.bt-seg button[aria-pressed="false"] { color: var(--bt-plane-layout-muted); }
.bt-plane-work-layout .bt-plane-work-scale > .bt-thumb { border-radius: var(--bt-plane-layout-control-radius); }
.bt-plane-work-calendar-grid { overflow: clip; }
.bt-plane-work-weekdays, .bt-plane-work-days, .bt-plane-work-calendar-events {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
}
.bt-plane-work-weekdays {
  padding-block: 6px;
  background: var(--bt-plane-layout-module);
  text-align: center;
  color: var(--bt-plane-layout-muted);
  font-size: 12px;
  line-height: 16px;
}
.bt-plane-work-weekday { min-inline-size: 0; padding-inline: 3px; overflow-wrap: anywhere; }
.bt-plane-work-week { position: relative; min-block-size: 72px; border-block-start: .5px solid var(--bt-plane-layout-stroke); }
.bt-plane-work-days { position: absolute; inset: 0; }
.bt-plane-work-day {
  padding: 6px;
  border-inline-end: .5px solid var(--bt-plane-layout-stroke);
  color: var(--bt-plane-layout-muted);
  font-size: 12px;
  line-height: 16px;
}
.bt-plane-work-day:last-child { border-inline-end: 0; }
.bt-plane-work-day.is-outside { background: var(--bt-plane-layout-module); }
.bt-plane-work-day time[aria-current="date"] {
  color: var(--bt-plane-layout-ink);
  font-weight: 500;
  text-decoration: underline var(--bt-plane-layout-accent);
  text-underline-offset: 3px;
}
.bt-plane-work-calendar-events {
  position: relative;
  padding-block: 28px 5px;
  grid-auto-rows: calc(var(--bt-plane-layout-control) + 4px);
  pointer-events: none;
}
.bt-plane-work-event {
  --bt-plane-event-mark: var(--bt-plane-layout-accent);
  --bt-plane-event-fill: var(--dsw-alias-state-business-tertiary, var(--bt-accent-soft));
  display: block;
  min-inline-size: 0;
  block-size: var(--bt-plane-layout-control);
  box-sizing: border-box;
  padding: 0;
  border: 0;
  border-radius: var(--bt-plane-layout-control-radius);
  background: transparent;
  color: inherit;
  text-align: start;
  font: inherit;
  font-size: 12px;
  line-height: 16px;
  cursor: pointer;
  touch-action: manipulation;
}
.bt-plane-work-event[data-priority="urgent"] {
  --bt-plane-event-mark: var(--dsw-alias-state-error-primary, var(--bt-danger));
  --bt-plane-event-fill: var(--bt-danger-soft);
}
.bt-plane-work-event[data-priority="high"] {
  --bt-plane-event-mark: var(--dsw-alias-state-warn-primary, var(--bt-star));
  --bt-plane-event-fill: var(--dsw-alias-state-warn-tertiary, var(--bt-tag-bg));
}
.bt-plane-work-event[data-priority="low"] {
  --bt-plane-event-mark: var(--dsw-alias-state-idle-primary, var(--bt-ink-3));
  --bt-plane-event-fill: var(--bt-plane-layout-module);
}
.bt-plane-work-event-label {
  box-sizing: border-box;
  display: block;
  block-size: var(--bt-plane-layout-control);
  padding-inline: min(6px, calc(var(--bt-plane-event-width, 28px) / 4));
  border-inline-start: 1px solid var(--bt-plane-event-mark);
  border-radius: inherit;
  corner-shape: inherit;
  background: var(--bt-plane-event-fill);
  line-height: var(--bt-plane-layout-control);
  white-space: nowrap;
  overflow: hidden;
}
.bt-plane-work-event-copy {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}
.bt-plane-work-event.is-cut-start > .bt-plane-work-event-label { border-inline-start-style: dashed; }
.bt-plane-work-event.is-cut-end > .bt-plane-work-event-label { border-inline-end: 1px dashed var(--bt-plane-event-mark); }
.bt-plane-work-calendar-event {
  grid-column: var(--bt-plane-day-column) / span var(--bt-plane-day-span);
  grid-row: var(--bt-plane-event-lane);
  margin-inline: 3px;
  align-self: start;
  pointer-events: auto;
}
.bt-plane-work-timeline > .bt-plane-work-scroll {
  --bt-plane-timeline-label: clamp(112px, 37cqi, 180px);
  scroll-padding-inline-start: calc(var(--bt-plane-timeline-label) + 6px);
}
.bt-plane-work-timeline-chart {
  --bt-plane-day-width: max(var(--bt-plane-day-minimum), calc((100cqi - var(--bt-plane-timeline-label) - 9px) / var(--bt-plane-track-days)));
  --bt-plane-track-width: calc(var(--bt-plane-day-width) * var(--bt-plane-track-days));
  display: grid;
  inline-size: max-content;
  grid-template-columns: var(--bt-plane-timeline-label) var(--bt-plane-track-width);
}
.bt-plane-work-timeline-chart[data-scale="day"] { --bt-plane-day-minimum: 34px; }
.bt-plane-work-timeline-chart[data-scale="week"] { --bt-plane-day-minimum: 12px; --bt-plane-grid-days: 7; }
.bt-plane-work-timeline-chart[data-scale="month"] { --bt-plane-day-minimum: 5px; --bt-plane-grid-days: 7; }
.bt-plane-work-axis-title, .bt-plane-work-axis, .bt-plane-work-track, .bt-plane-work-timeline-title {
  position: relative;
  border-block-end: .5px solid var(--bt-plane-layout-stroke);
}
.bt-plane-work-axis-title, .bt-plane-work-timeline-title {
  position: sticky;
  inset-inline-start: 0;
  z-index: 1;
  min-inline-size: 0;
  padding: 6px 8px;
  border-inline-end: .5px solid var(--bt-plane-layout-stroke);
  background: var(--bt-plane-layout-surface);
  overflow-wrap: anywhere;
}
.bt-plane-work-axis-title, .bt-plane-work-axis {
  background: var(--bt-plane-layout-module);
  color: var(--bt-plane-layout-muted);
  font-size: 12px;
  line-height: 16px;
}
.bt-plane-work-axis-title { border-start-start-radius: var(--dsw-radius-lg, 16px); }
.bt-plane-work-axis { border-start-end-radius: var(--dsw-radius-lg, 16px); }
.bt-plane-work-axis-tick {
  box-sizing: border-box;
  position: absolute;
  inset-block-start: 0;
  inset-inline-start: calc(var(--bt-plane-tick-start) * var(--bt-plane-day-width));
  inline-size: calc(var(--bt-plane-tick-days) * var(--bt-plane-day-width));
  block-size: 100%;
  padding: 6px 4px;
  border-inline-start: .5px solid var(--bt-plane-layout-stroke);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.bt-plane-work-timeline-row { display: contents; }
.bt-plane-work-timeline-title { min-block-size: 48px; align-content: center; }
.bt-plane-work-timeline-row:last-child > .bt-plane-work-timeline-title { border-end-start-radius: var(--dsw-radius-lg, 16px); }
.bt-plane-work-timeline-row:last-child > .bt-plane-work-track { border-end-end-radius: var(--dsw-radius-lg, 16px); }
.bt-plane-work-timeline-row:last-child > :is(.bt-plane-work-timeline-title, .bt-plane-work-track) { border-block-end: 0; }
.bt-plane-work-track {
  background-image: linear-gradient(to right, var(--bt-plane-layout-stroke) .5px, transparent .5px);
  background-size: calc(var(--bt-plane-day-width) * var(--bt-plane-grid-days, 1)) 100%;
}
.bt-plane-work-timeline-event {
  --bt-plane-event-offset: calc(var(--bt-plane-event-start) * var(--bt-plane-day-width));
  --bt-plane-event-width: calc(var(--bt-plane-event-days) * var(--bt-plane-day-width) - 1px);
  --bt-plane-event-hit-width: max(var(--bt-plane-layout-control), var(--bt-plane-event-width));
  --bt-plane-event-hit-offset: min(var(--bt-plane-event-offset), calc(var(--bt-plane-track-width) - var(--bt-plane-event-hit-width)));
  position: absolute;
  inset-block-start: 50%;
  inset-inline-start: var(--bt-plane-event-hit-offset);
  inline-size: var(--bt-plane-event-hit-width);
  transform: translateY(-50%);
  scroll-margin-inline: 4px;
}
.bt-plane-work-timeline-event > .bt-plane-work-event-label {
  container: plane-event / inline-size;
  position: absolute;
  inset-block-start: 0;
  inset-inline-start: calc(var(--bt-plane-event-offset) - var(--bt-plane-event-hit-offset));
  inline-size: var(--bt-plane-event-width);
}
.bt-plane-work-today-line {
  position: absolute;
  inset-block: 0;
  inset-inline-start: calc(var(--bt-plane-today-day) * var(--bt-plane-day-width));
  inline-size: 1px;
  background: var(--bt-plane-layout-accent);
  opacity: .55;
}
@supports (corner-shape: superellipse(1.5)) {
  .bt-plane-work-layout :is(.bt-plane-work-list, .bt-plane-work-column, .bt-plane-work-card, .bt-plane-work-table-surface, .bt-plane-work-link, .bt-plane-work-unscheduled, .bt-plane-work-calendar-grid, .bt-plane-work-event, .bt-plane-work-timeline-chart, .bt-plane-work-axis-title, .bt-plane-work-axis, .bt-plane-work-timeline-title, .bt-plane-work-track, .bt-plane-work-action),
  .bt-plane-work-layout :is(.bt-plane-work-scale, .bt-plane-work-scale button, .bt-plane-work-scale .bt-thumb) {
    corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  }
}
@media (hover: hover) {
  .bt-plane-work-card:hover, .bt-plane-work-link:hover,
  .bt-plane-work-layout .bt-plane-work-action.bt-soft:hover { background: var(--bt-plane-layout-hover); }
  .bt-plane-work-event:hover > .bt-plane-work-event-label {
    outline: 1px solid var(--bt-plane-event-mark);
    outline-offset: -1px;
  }
  .bt-plane-work-layout .bt-plane-work-scale.bt-seg button[aria-pressed="false"]:hover { color: var(--bt-plane-layout-ink); }
}
@media (pointer: coarse) {
  .bt-plane-work-layout {
    --bt-plane-layout-control: 36px;
    --bt-plane-layout-control-radius: var(--dsw-radius-md, 12px);
  }
  .bt-plane-work-layout .bt-plane-work-scale.bt-seg { border-radius: var(--dsw-radius-lg, 16px); }
}
@container plane-work (max-width: 520px) {
  .bt-plane-work-kanban {
    grid-template-columns: minmax(0, 1fr);
    grid-auto-flow: row;
    grid-auto-columns: auto;
  }
  .bt-plane-work-calendar .bt-plane-work-day { padding-inline: 4px; }
  .bt-plane-work-calendar .bt-plane-work-weekday { padding-inline: 2px; }
}
@container plane-work (max-width: 624px) {
  .bt-plane-work-table th, .bt-plane-work-table td { padding-inline: 8px; }
  .bt-plane-work-table th:first-child, .bt-plane-work-table td:first-child {
    position: sticky;
    inset-inline-start: 0;
    z-index: 1;
    inline-size: clamp(160px, 47cqi, 200px);
    border-inline-end: .5px solid var(--bt-plane-layout-stroke);
    background: var(--bt-plane-layout-surface);
  }
  .bt-plane-work-table th:first-child { padding-inline-start: 12px; background: var(--bt-plane-layout-module); }
  .bt-plane-work-table td:first-child { padding-inline-start: 6px; }
}
@container plane-event (max-width: 16px) {
  .bt-plane-work-event-copy { visibility: hidden; }
}
`

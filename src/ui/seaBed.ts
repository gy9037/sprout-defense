import { MAP_TILE_IDS as ids } from '../core/config.ts';

// 海岸轮廓、浅滩、航线和按钮共用同一套百分比坐标。
export function seaBed(points: readonly {id: string; xPct: number; yPct: number}[]) {
  const islands = points.map(({id, xPct, yPct}, idx) => {
    const rock = id === ids.lighthouseOutpost || id === ids.salvageYard || id === ids.exploreNorth;
    const sand = id === ids.exploreSouth;
    const r = rock ? 84 : sand ? 96 : 57;
    const ring = Array.from({length: 48}, (_,i) => {
      const a = Math.PI * i / 24;
      const d = r * (1 + .19*Math.sin(3*a+idx) + .12*Math.sin(7*a-idx) + .06*Math.cos(19*a));
      return `${(d*Math.cos(a)).toFixed(1)},${(d*.56*Math.sin(a)).toFixed(1)}`;
    }).join(' ');
    return `<g transform="translate(${xPct*10} ${yPct*6.2})">
      ${[2,1.55,1.25,1].map(k=>`<polygon points="${ring}" transform="scale(${k})" fill="#528d88" fill-opacity=".11" stroke="#89bdb1" stroke-opacity=".32" stroke-width=".7"/>`).join('')}
      ${rock || sand ? `<polygon points="${ring}" fill="${sand?'#96845d':'#516762'}" stroke="#adc4a9" stroke-width="2"/>
      <polygon points="${ring}" transform="scale(.85)" fill="url(#chart-hatch)" stroke="#b8b792" stroke-opacity=".6"/>` : ''}
      <circle r="40" fill="none" stroke="#8ac9cb" stroke-dasharray="2 6" opacity=".5"/>
    </g>`;
  }).join('');
  return `<svg class="sea-bed" viewBox="0 0 1000 620" preserveAspectRatio="none" aria-hidden="true">
  <defs>
    <radialGradient id="chart-blue"><stop stop-color="#225365"/><stop offset="1" stop-color="#0b2331"/></radialGradient>
    <pattern id="chart-grid" width="62.5" height="62" patternUnits="userSpaceOnUse"><path d="M0 62V0H62.5" fill="none" stroke="#94c8c6" stroke-opacity=".26"/><path d="M26 31h10m-5 -5v10" stroke="#8abfbc" stroke-opacity=".24"/></pattern>
    <pattern id="chart-hatch" width="7" height="7" patternUnits="userSpaceOnUse"><path d="M0 7L7 0" stroke="#242f28" opacity=".42" stroke-width="3"/></pattern>
  </defs>
  <rect width="1000" height="620" fill="url(#chart-blue)"/>
  <path id="headland" d="M-20 -20 H440L404 21 351 26 307 59 241 69 190 119 154 107 125 138 94 139 69 197 25 228 15 314 -20 335Z" fill="#495c55" stroke="#a1b299" stroke-width="3"/>
  <use href="#headland" fill="none" opacity=".12" stroke-width="32" transform="translate(25 20)"/>
  <use href="#headland" transform="translate(1000 620) rotate(180) scale(.72 .62)"/>
  <rect width="1000" height="620" fill="url(#chart-grid)"/>
  ${islands}
  <g transform="translate(90 508)" stroke="#b2d1c4" fill="none" opacity=".82">
    <circle r="45"/><circle r="39" stroke-dasharray="1 5"/><path d="M-52 0H52M0 -53V53M-30 -30L30 30M30 -30L-30 30"/>
    <path d="M0 -45L10 8 0 0 -10 8Z" fill="#ebbb75"/><text x="-6" y="-59" fill="#eac585" stroke="none" font-size="17">N</text>
  </g>
  <g fill="#cce0ce" opacity=".62" font-family="monospace" font-size="14" letter-spacing="3"><text x="37" y="48">近 海 · 01</text><text x="740" y="580">S E　 水 道</text></g>
  </svg>`;
}

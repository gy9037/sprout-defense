import { WEAPONS, EXPEDITION, type WeaponId } from '../core/config.ts';
import { idleWorkers, productionWorkers, type GameState, type SquadMemberLoadout } from '../core/state.ts';
import { MAG_ROUNDS, MAX_MAGS } from '../core/loadout.ts';
import { renderIcon } from '../assets/icons.ts';

export type Seat = { weapon?: WeaponId; ammo: number };
export function packedSquad(seats: Seat[]): SquadMemberLoadout[] {
  if (!seats.every(m => m.weapon && m.ammo > 0)) return [];
  return seats.map(m => ({weapon:m.weapon!, ammo:m.ammo}));
}

export function rosterView(s: GameState, seats: Seat[], selected: number, target: string, first: boolean, ready: boolean, error: string, enemyCount?:number) {
  const idle = idleWorkers(s);
  const member = seats[selected];
  const gun = member?.weapon;
  const available = (weapon:WeaponId) => {
    const others = seats.filter((m,i)=> i!==selected && m.weapon===weapon);
    return {guns:(weapon==='pistol'?s.pistols:s.rifles)-others.length,
      ammo:s.ammo[WEAPONS[weapon].ammoRecipe]-others.reduce((sum,m)=>sum+m.ammo,0)};
  };
  const weapons = (['pistol','ak47'] as const).map(w=>{
    const {guns,ammo} = available(w);
    return `<button data-act="equip" data-gun="${w}" ${!member || guns<1 || (first&&w!=='pistol')?'disabled':''} aria-pressed="${gun===w}">
      ${renderIcon(w,WEAPONS[w].name,44)}<span><b>${WEAPONS[w].name}</b><small>可用 ${guns} 把 · ${ammo} 发</small></span></button>`;
  }).join('');
  const stage = !member?0:!gun?1:!member.ammo?2:3;
  const hint = [
    '点「＋ 加入船员」从待命人员中调入一人。确认出征前都能撤下。',
    '选中左侧席位，再点右侧武器。换枪后需要重新装弹。',
    '点「＋ 1 夹」装入对应弹药，每夹 '+MAG_ROUNDS+' 发。可用减号卸下。',
    '点左侧席位可换枪、调弹或撤下船员。后续出征可继续点「＋ 加入船员」扩充小队。'
  ][stage];
  const left = gun ? available(gun).ammo : 0;
  const shortage = !idle ? '没有待命船员，请先招募或从生产间抽调。'
    : !seats.length ? '' : !gun ? '请选择武器' : !member.ammo && left < MAG_ROUNDS ? '弹药不足一夹。去生产间选配方，关闭自动卖弹后备弹。'
    : !member.ammo ? '还没有装弹' : !packedSquad(seats).length ? '另有船员未配齐武器和弹药' : error;
  return `<div class="modal" data-k="dispatch-prep-backdrop"><div class="sortie" data-k="dispatch-prep-modal" role="dialog" aria-label="出征整备">
    <div class="voyage-kicker">${target}　/　${first ? '安全搜救 · '+EXPEDITION.tutorialWreckDurationMs/1000+' 秒' : enemyCount!=null ? '占领战 · 守军 '+enemyCount+' 人' : '探索搜救'}</div>
    <h2>${['编入待命船员','选择主武器','装入弹药','核对出征小队'][stage]}</h2>
    <p>${hint}</p>
    <div class="fit-grid">
      <section><b>小队 ${seats.length} 人　·　可加 ${Math.max(0,idle-seats.length)} 人</b>
        ${seats.map((m,i)=>`<button data-act="seat" data-index="${i}" aria-pressed="${i===selected}">船员 ${i+1}　${m.weapon ? WEAPONS[m.weapon].name+' · '+m.ammo+' 发':'未配装'}</button>`).join('')}
        <button data-act="choose-crew" ${idle<=seats.length || (first && seats.length>0)?'disabled':''}>＋ 加入船员</button>
        ${member?'<button data-act="release-crew">撤下当前船员</button>':''}
        ${productionWorkers(s)>0?'<button data-act="pull-worker">从产线抽调 1 人</button>':''}
      </section>
      <section><b>${member?'船员 '+(selected+1)+' 的装备':'待选装备'}</b>${weapons}
        <div class="mags"><button data-act="unload" ${!member?.ammo?'disabled':''}>− 1 夹</button>
          <strong>${member?.ammo??0} 发</strong>
          <button data-act="load-mag" ${!gun || member.ammo+MAG_ROUNDS>left || member.ammo>=MAG_ROUNDS*MAX_MAGS?'disabled':''}>＋ 1 夹</button>
        </div>
      </section>
    </div>
    <p class="${shortage?'warn':'muted'}">${shortage || (first?'首航带一名船员即可。没有战斗，枪和弹药会随队归还。':enemyCount!=null?'交战会消耗弹药，船员可能阵亡。出发后不能更换装备。':'搜救结束后船员与装备归队。')}</p>
    <div class="voyage-actions"><button data-act="close-dispatch-modal">返回地图</button>
    ${!first?'<button data-act="toggle-roster">使用配套方案</button>':''}
    <button class="btn-primary" data-act="confirm-dispatch" ${ready?'':'disabled'}>确认出征 · ${seats.length} 人</button></div>
  </div></div>`;
}

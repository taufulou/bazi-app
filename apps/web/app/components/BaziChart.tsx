"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import styles from "./BaziChart.module.css";
import ElementExplanation, { type ElementClickInfo } from "./ElementExplanation";
import { extractGodRoles, extractFourPillars, type GodRoles, type ElementType, type FourPillarsPayload, type ChartPurchase } from "../lib/element-explanation-api";

// ============================================================
// Types (matching Python engine output)
// ============================================================

interface HiddenStemGod {
  stem: string;
  element: string;
  tenGod: string;
}

interface PillarData {
  stem: string;
  branch: string;
  stemElement: string;
  branchElement: string;
  hiddenStems: string[];
  hiddenStemGods?: HiddenStemGod[];
  tenGod: string | null;
  naYin: string;
  shenSha: string[];
  lifeStage?: string;
}

interface DayMasterData {
  element: string;
  yinYang: string;
  strength: string;
  strengthScore: number;
  pattern: string;
  sameParty: number;
  oppositeParty: number;
  favorableGod: string;
  usefulGod: string;
  idleGod: string;
  tabooGod: string;
  enemyGod: string;
}

interface LuckPeriodData {
  startAge: number;
  endAge: number;
  startYear: number;
  endYear: number;
  stem: string;
  branch: string;
  tenGod: string;
  isCurrent: boolean;
}

interface ShenShaData {
  name: string;
  pillar: string;
  branch: string;
}

interface BaziChartData {
  fourPillars: {
    year: PillarData;
    month: PillarData;
    day: PillarData;
    hour: PillarData;
  };
  dayMaster: DayMasterData;
  dayMasterStem: string;
  fiveElementsBalanceZh: Record<string, number>;
  fiveElementsBalance: Record<string, number>;
  trueSolarTime: {
    clock_time: string;
    true_solar_time: string;
    total_adjustment?: number;
  };
  lunarDate: {
    year: number;
    month: number;
    day: number;
    isLeapMonth: boolean;
  };
  luckPeriods: LuckPeriodData[];
  allShenSha: ShenShaData[];
  kongWang: string[];
  ganZhi?: string;
  // Extra palaces (optional — returned by engine)
  taiYuan?: { stem: string; branch: string; naYin: string };
  mingGong?: { stem: string; branch: string; naYin: string };
  taiXi?: { stem: string; branch: string; naYin: string };
  shenGong?: { stem: string; branch: string; naYin: string };
  // Seasonal states (旺相休囚死)
  seasonalStates?: Record<string, string>;
}

interface BaziChartProps {
  data: BaziChartData;
  name?: string;
  birthDate?: string;
  birthTime?: string;
  visibleSections?: number; // 0-6. undefined = all visible (backwards compatible)
  hideSections?: number[];  // array of section indices to skip (e.g. [2,4,5])
  purchase?: ChartPurchase; // The reading this chart belongs to, if any. Members need none.
  gender?: string;          // For gender-specific explanations
  onElementClick?: (info: ElementClickInfo) => void; // Optional external callback
}

// ============================================================
// Helper
// ============================================================

/** Darker element colors for light background (matches design-preview.html) */
const CHART_ELEMENT_COLORS: Record<string, string> = {
  "木": "#2E7D32",
  "火": "#D32F2F",
  "土": "#8D6E63",
  "金": "#B8860B",
  "水": "#1565C0",
};

function getChartElementColor(element: string): string {
  return CHART_ELEMENT_COLORS[element] || "#8D6E63";
}

/**
 * Darker cuts of the element palette, for SMALL text only.
 *
 * `CHART_ELEMENT_COLORS` is a DISPLAY palette: correct at the 24px bold 天干/地支
 * glyphs, where WCAG's 3:1 large-text floor applies. It is NOT safe for the 14px
 * 藏干 cells — measured on the real page against the white card:
 *
 *   金 #B8860B  3.25:1   土 #8D6E63  4.42:1     (at full opacity)
 *
 * Both are under the 4.5:1 that small text needs, and the cell additionally faded
 * the 2nd and 3rd hidden stems to `opacity: 0.7`, which took them to **2.21:1
 * (庚金), 2.68:1 (戊土), 2.92:1 (甲木)** — failing even the large-text floor. That
 * fade is why 藏干 was the hardest thing on the page to read, and no increase in
 * SIZE could have fixed it.
 *
 * This mirrors the split already documented for the mobile app, where
 * `colors.metalText` #8F6707 exists for exactly this reason — see the
 * "Mobile display-vs-text split" note in CLAUDE.md. Keep the two in sync.
 *
 * Display sizes keep the original palette; do not "unify" these.
 */
const CHART_ELEMENT_COLORS_SMALL: Record<string, string> = {
  金: "#8F6707", // 3.25:1 -> 5.11:1
  土: "#7A5B50", // 4.42:1 -> 6.04:1
};

function getChartElementTextColor(element: string): string {
  return CHART_ELEMENT_COLORS_SMALL[element] || getChartElementColor(element);
}

/** Earthly Branch → Chinese Zodiac Animal */
const BRANCH_ZODIAC: Record<string, string> = {
  "子": "鼠", "丑": "牛", "寅": "虎", "卯": "兔",
  "辰": "龍", "巳": "蛇", "午": "馬", "未": "羊",
  "申": "猴", "酉": "雞", "戌": "狗", "亥": "豬",
};

const STRENGTH_LABELS: Record<string, string> = {
  very_weak: "極弱",
  weak: "偏弱",
  neutral: "中和",
  strong: "偏強",
  very_strong: "極強",
};

// Contextual loading messages for staged reveal (index = visibleSections value)
const REVEAL_MESSAGES: Record<number, string> = {
  1: "正在排列四柱...",
  2: "正在分析五行能量...",
  3: "正在解讀日主強弱...",
  4: "正在推算大運走勢...",
  5: "正在排列神煞...",
};

// SVG ring constants for Five Elements animation
const RING_RADIUS = 28;
const CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

// ============================================================
// Component
// ============================================================

/** Pillar key → Chinese label */
const PILLAR_LABELS: Record<string, string> = {
  year: "年柱", month: "月柱", day: "日柱", hour: "時柱",
};

/**
 * The standalone 神煞 & 空亡 section (index 5), turned OFF at the owner's request.
 *
 * It was always a second rendering of data the pillars table already shows: the
 * 神煞 row carries the same names per pillar, so the section repeated them in a
 * flat list and added 空亡. Hidden rather than deleted — flip to `true` to bring
 * it back. Note 空亡 does NOT disappear entirely: the engine can return it as one
 * of a pillar's 神煞 names, and that renders in the 神煞 ROW of the pillars table,
 * which is untouched. What is gone is this section's flat list and its 「空亡：」 line.
 *
 * Kept here rather than pushed to call sites so both the reading page and compat
 * agree; compat already passed `hideSections={[2, 4, 5]}`, so this only changes
 * what the reading page shows. Mobile mirrors this in its own BaziChart.
 */
const SHOW_SHENSHA_SECTION = false;

/**
 * How many sections the staged reveal should walk — DERIVED from the flag above,
 * not hardcoded, so the two can never drift.
 *
 * They did drift the moment 神煞 was hidden: the driver still stepped to 6, so the
 * reveal sat on 「正在排列神煞...」 for CHART_REVEAL_DELAYS[5] = 1200ms and then ended
 * with nothing new on screen — a spinner promising content that no longer exists.
 * Exported because the driver lives in reading/[type]/page.tsx; importing it means
 * turning the flag back on restores that step automatically.
 */
export const CHART_REVEAL_SECTIONS = SHOW_SHENSHA_SECTION ? 6 : 5;

export default function BaziChart({ data, name, birthDate, birthTime, visibleSections, hideSections, purchase, gender, onElementClick }: BaziChartProps) {
  const { fourPillars: fp, dayMaster: dm, lunarDate } = data;
  // 時辰未知: the engine blanks the hour pillar (empty stem) for unknown-時辰 charts.
  const hourUnknown = !fp.hour?.stem;
  const pillars = [
    { key: "hour", label: "時柱", data: fp.hour },
    { key: "day", label: "日柱", data: fp.day },
    { key: "month", label: "月柱", data: fp.month },
    { key: "year", label: "年柱", data: fp.year },
  ];

  // ── Element Explanation bottom sheet state ──
  const [selectedElement, setSelectedElement] = useState<ElementClickInfo | null>(null);
  const godRoles: GodRoles = useMemo(() => extractGodRoles(data), [data]);
  const fourPillarsPayload: FourPillarsPayload = useMemo(() => extractFourPillars(data), [data]);

  const handleElementClick = useCallback(
    (elementType: ElementType, value: string, pillarKey: string) => {
      const info: ElementClickInfo = {
        elementType,
        value,
        pillar: pillarKey as 'year' | 'month' | 'day' | 'hour',
        pillarLabel: PILLAR_LABELS[pillarKey] || pillarKey,
      };
      setSelectedElement(info);
      onElementClick?.(info);
    },
    [onElementClick],
  );

  // Show one-time hint on first visit
  const [showHint, setShowHint] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const key = 'bazi_element_hint_shown';
    if (!localStorage.getItem(key)) {
      setShowHint(true);
      localStorage.setItem(key, '1');
      const t = setTimeout(() => setShowHint(false), 5000);
      return () => clearTimeout(t);
    }
  }, []);

  // Staged reveal: whether a section at the given index should be visible
  const isVisible = (index: number) =>
    (visibleSections === undefined || visibleSections > index)
    && !(hideSections?.includes(index));
  const isRevealing = visibleSections !== undefined;

  // Five Elements SVG ring animation trigger
  const [animateElements, setAnimateElements] = useState(false);
  useEffect(() => {
    if (animateElements) return; // Already triggered — don't re-arm
    if (visibleSections === undefined || visibleSections > 2) {
      const t = setTimeout(() => setAnimateElements(true), 100);
      return () => clearTimeout(t);
    }
  }, [visibleSections, animateElements]);

  // Helper: wrap content in reveal animation div when staged reveal is active
  const revealWrap = (content: React.ReactNode) =>
    isRevealing ? <div className={styles.revealSection}>{content}</div> : content;

  return (
    <div className={styles.chartContainer}>
      {/* Section 0: Profile Header */}
      {isVisible(0) && revealWrap(
        <div className={styles.profileHeader}>
          {name && <div className={styles.profileName}><span data-no-zh="">{name}</span> 的八字命盤</div>}
          <div className={styles.profileDates}>
            {birthDate && <>公曆：{birthDate} {hourUnknown ? "（時辰未知）" : birthTime}<br /></>}
            農曆：{lunarDate.year}年{lunarDate.isLeapMonth ? "閏" : ""}
            {lunarDate.month}月{lunarDate.day}日
          </div>
          {hourUnknown && (
            <div className={styles.hourUnknownBasis}>
              由於未提供出生時辰，本命盤只用「年、月、日」推算，約可掌握七成。與時辰有關的內容（出生那個時辰、子女運、晚年運等）暫不顯示。
            </div>
          )}
        </div>
      )}

      {/* Section 1: Four Pillars Table */}
      {isVisible(1) && revealWrap(
        <div className={styles.pillarsSection}>
          {/* ◆八字命格◆ Gradient Header */}
          <div className={styles.chartHeader}>
            <span className={styles.chartHeaderTitle}>
              <span className={styles.chartHeaderDiamond}>◆</span>
              八字命格
              <span className={styles.chartHeaderDiamond}>◆</span>
            </span>
          </div>
          {showHint && (
            <div className={styles.hintText}>
              💡 點擊任意欄位查看解讀
            </div>
          )}
          <table className={styles.pillarsTable}>
            <thead>
              <tr>
                <th></th>
                {pillars.map((p) => (
                  <th key={p.key}>
                    {p.label}
                    {p.key === "hour" && hourUnknown && (
                      <span className={styles.hourUnknownTag}>時辰未知</span>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {/* Ten Gods row */}
              <tr>
                <td className={styles.pillarLabel}>十神</td>
                {pillars.map((p) => (
                  <td
                    key={p.key}
                    className={`${styles.tenGodCell} ${p.key !== "day" && p.data.tenGod ? styles.clickableCell : ""}`}
                    onClick={() => p.key !== "day" && p.data.tenGod && handleElementClick("ten_god", p.data.tenGod, p.key)}
                  >
                    {p.key === "day" ? "日元" : (p.data.tenGod || "—")}
                  </td>
                ))}
              </tr>
              {/* Combined Heavenly Stems + Earthly Branches */}
              <tr>
                <td className={styles.pillarLabel}>天干<br/>地支</td>
                {pillars.map((p) => (
                  <td key={p.key} className={styles.stemBranchCell}>
                    {p.key === "hour" && hourUnknown ? (
                      <div className={styles.hourUnknownCell}>時辰<br />未知</div>
                    ) : (
                      <>
                        <div
                          className={`${styles.stemChar} ${styles.clickableInline}`}
                          style={{ color: getChartElementColor(p.data.stemElement) }}
                          onClick={() => handleElementClick("stem", p.data.stem, p.key)}
                        >
                          {p.data.stem}
                        </div>
                        <div className={styles.branchWrap}>
                          <span
                            className={`${styles.branchChar} ${styles.clickableInline}`}
                            style={{ color: getChartElementColor(p.data.branchElement) }}
                            onClick={() => handleElementClick("branch", p.data.branch, p.key)}
                          >
                            {p.data.branch}
                          </span>
                          <span className={styles.zodiacLabel}>
                            {BRANCH_ZODIAC[p.data.branch] || ""}
                          </span>
                        </div>
                      </>
                    )}
                  </td>
                ))}
              </tr>
              {/* Hidden Stems with inline 副星 */}
              <tr>
                <td className={styles.pillarLabel}>藏干</td>
                {pillars.map((p) => (
                  <td key={p.key} className={styles.hiddenStemsCell}>
                    {(p.data.hiddenStemGods || []).length > 0
                      ? p.data.hiddenStemGods!.map((hsg, i) => (
                          <span
                            key={i}
                            className={`${styles.hiddenStem} ${styles.clickableInline}`}
                            onClick={() => handleElementClick("hidden_stem", hsg.stem, p.key)}
                          >
                            {/* TEN GOD FIRST, and it is the prominent line. The
                                十神 is the interpretation — what the hidden stem
                                MEANS — while 庚金 is the raw datum you can already
                                read off the branch. The emphasis used to be the
                                other way round.
                                No full-width（）— they are a whole character wide
                                each in CJK and were tripling this cell's required
                                width. See .hiddenStemGod in BaziChart.module.css. */}
                            <span className={styles.hiddenStemGod}>{hsg.tenGod}</span>
                            {/* No opacity fade. It was `i === 0 ? 1 : 0.7`, which
                                pushed 庚金 to 2.21:1 against the white card — below
                                even the 3:1 large-text floor. 本氣/中氣/餘氣 rank is
                                already carried by ORDER; it does not need to be
                                paid for in contrast. The element colour stays here
                                even though this is now the smaller line — that is
                                what `getChartElementTextColor` exists for, as it
                                returns the AA-safe cut for small text. */}
                            <span
                              className={styles.hiddenStemElement}
                              style={{
                                color: getChartElementTextColor(hsg.element || STEM_ELEMENT[hsg.stem] || "土"),
                              }}
                            >
                              {hsg.stem}{hsg.element || STEM_ELEMENT[hsg.stem]}
                            </span>
                          </span>
                        ))
                      : (p.data.hiddenStems || []).map((hs, i) => (
                          <span
                            key={i}
                            className={`${styles.hiddenStem} ${styles.clickableInline}`}
                            style={{
                              // Same contrast reasoning as the branch above.
                              color: getChartElementTextColor(getHiddenStemElement(hs)),
                            }}
                            onClick={() => handleElementClick("hidden_stem", hs, p.key)}
                          >
                            {hs}{STEM_ELEMENT[hs]}
                          </span>
                        ))
                    }
                  </td>
                ))}
              </tr>
              {/* Life Stage (十二運) */}
              {fp.year.lifeStage && (
                <tr>
                  <td className={styles.pillarLabel}>十二運</td>
                  {pillars.map((p) => (
                    <td
                      key={p.key}
                      className={`${styles.lifeStageCell} ${p.data.lifeStage ? styles.clickableCell : ""}`}
                      onClick={() => p.data.lifeStage && handleElementClick("life_stage", p.data.lifeStage, p.key)}
                    >
                      {p.data.lifeStage || "—"}
                    </td>
                  ))}
                </tr>
              )}
              {/* Na Yin */}
              <tr>
                <td className={styles.pillarLabel}>納音</td>
                {pillars.map((p) => (
                  <td
                    key={p.key}
                    className={`${styles.nayinCell} ${styles.clickableCell}`}
                    onClick={() => handleElementClick("nayin", p.data.naYin, p.key)}
                  >
                    {p.data.naYin}
                  </td>
                ))}
              </tr>
              {/* Shen Sha per pillar */}
              <tr>
                <td className={styles.pillarLabel}>神煞</td>
                {pillars.map((p) => (
                  <td key={p.key} className={styles.shenShaCell}>
                    {p.data.shenSha.length > 0
                      ? p.data.shenSha.map((sha, i) => (
                          <span
                            key={i}
                            className={`${styles.shenShaItem} ${styles.clickableInline}`}
                            onClick={() => handleElementClick("shensha", sha, p.key)}
                          >
                            {sha}
                          </span>
                        ))
                      : "—"}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>

          {/* Extra Palaces: 命宮, 身宮, 胎元, 胎息 */}
          {(data.mingGong || data.shenGong || data.taiYuan || data.taiXi) && (
            <div className={styles.extraPalaces}>
              {[
                { label: "命宮", data: data.mingGong },
                { label: "身宮", data: data.shenGong },
                { label: "胎元", data: data.taiYuan },
                { label: "胎息", data: data.taiXi },
              ].filter((p) => p.data != null).map((palace) => (
                <div key={palace.label} className={styles.palaceItem}>
                  <span className={styles.palaceLabel}>{palace.label}</span>
                  <span
                    className={styles.palaceStem}
                    style={{ color: getChartElementColor(getStemElement(palace.data!.stem)) }}
                  >
                    {palace.data!.stem}
                  </span>
                  <span
                    className={styles.palaceBranch}
                    style={{ color: getChartElementColor(getBranchElement(palace.data!.branch)) }}
                  >
                    {palace.data!.branch}
                  </span>
                  <span className={styles.palaceNayin}>{palace.data!.naYin}</span>
                </div>
              ))}
            </div>
          )}

          {/* 旺相休囚死 Seasonal States */}
          {data.seasonalStates && Object.keys(data.seasonalStates).length > 0 && (
            <div className={styles.seasonalStates}>
              <span className={styles.seasonalLabel}>旺相休囚死：</span>
              {Object.entries(data.seasonalStates).map(([element, state]) => (
                <span
                  key={element}
                  className={`${styles.seasonalItem} ${styles.clickableInline}`}
                  onClick={() => handleElementClick("seasonal_state", state, "month")}
                >
                  <span style={{ color: getChartElementColor(element) }}>{element}</span>
                  <span className={styles.seasonalState}>{state}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Section 2: Five Elements Balance (SVG Ring Animation) */}
      {isVisible(2) && revealWrap(
        <div className={styles.section}>
          <h3 className={styles.sectionTitle}>五行能量</h3>
          <div className={styles.elementsGrid}>
            {(["木", "火", "土", "金", "水"] as const).map((element) => {
              const pct = data.fiveElementsBalanceZh[element] || 0;
              const color = getChartElementColor(element);
              return (
                <div key={element} className={styles.elementBar}>
                  <div className={styles.elementRingWrap}>
                    <svg viewBox="0 0 70 70" className={styles.elementRingSvg}>
                      {/* Background ring */}
                      <circle cx="35" cy="35" r={RING_RADIUS} fill="none"
                        stroke="rgba(0,0,0,0.06)" strokeWidth="4" />
                      {/* Animated progress ring */}
                      <circle cx="35" cy="35" r={RING_RADIUS} fill="none"
                        stroke={color} strokeWidth="4" strokeLinecap="round"
                        strokeDasharray={CIRCUMFERENCE}
                        strokeDashoffset={animateElements ? CIRCUMFERENCE * (1 - pct / 100) : CIRCUMFERENCE}
                        transform="rotate(-90 35 35)"
                        className={styles.elementProgressRing} />
                    </svg>
                    {/* CJK character overlaid — NOT SVG <text> for font consistency on iOS Safari */}
                    <span className={styles.elementRingChar} style={{ color }}>{element}</span>
                  </div>
                  <div className={styles.elementPercent}>
                    {pct.toFixed(1)}%
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Section 3: Day Master Analysis */}
      {isVisible(3) && revealWrap(
        <div className={styles.section}>
          <h3 className={styles.sectionTitle}>日主分析</h3>
          <div className={styles.dayMasterCard}>
            <div className={styles.dmItem}>
              <span className={styles.dmLabel}>日主</span>
              <span
                className={styles.dmValue}
                style={{ color: getChartElementColor(dm.element) }}
              >
                {data.dayMasterStem}（{dm.element}{dm.yinYang}）
              </span>
            </div>
            <div className={styles.dmItem}>
              <span className={styles.dmLabel}>旺衰</span>
              <span className={styles.dmValue}>
                {STRENGTH_LABELS[dm.strength] || dm.strength}
                （{dm.strengthScore}分）
              </span>
            </div>
            <div className={styles.dmItem}>
              <span className={styles.dmLabel}>格局</span>
              <span className={styles.dmValue}>{dm.pattern}</span>
            </div>
            <div className={styles.dmItem}>
              <span className={styles.dmLabel}>陰陽</span>
              <span className={styles.dmValue}>{dm.yinYang}</span>
            </div>

            {/* Strength Bar */}
            <div className={styles.strengthBar}>
              <div className={styles.strengthBarInner}>
                <div
                  className={styles.strengthSame}
                  style={{ width: `${dm.sameParty}%` }}
                >
                  {dm.sameParty}%
                </div>
                <div
                  className={styles.strengthOpposite}
                  style={{ width: `${dm.oppositeParty}%` }}
                >
                  {dm.oppositeParty}%
                </div>
              </div>
              <div className={styles.strengthLabels}>
                <span>同黨（比劫印）</span>
                <span>異黨（食傷財官）</span>
              </div>
            </div>

            {/* Gods */}
            <div className={styles.godsRow}>
              <span className={styles.godTagFavorable}>
                喜神：{dm.favorableGod}
              </span>
              <span className={styles.godTagUseful}>
                用神：{dm.usefulGod}
              </span>
              <span className={styles.godTagIdle}>
                閒神：{dm.idleGod}
              </span>
              <span className={styles.godTagTaboo}>
                忌神：{dm.tabooGod}
              </span>
              <span className={styles.godTagEnemy}>
                仇神：{dm.enemyGod}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Section 4: Luck Periods */}
      {isVisible(4) && data.luckPeriods.length > 0 && revealWrap(
        <div className={styles.section}>
          <h3 className={styles.sectionTitle}>大運</h3>
          <div className={styles.timelineScroll}>
            <div className={styles.timelineRow}>
              {data.luckPeriods.map((lp, i) => (
                <div
                  key={i}
                  className={
                    lp.isCurrent
                      ? styles.periodCardCurrent
                      : styles.periodCard
                  }
                >
                  <div className={styles.periodAge}>
                    {lp.startAge}–{lp.endAge}歲
                  </div>
                  <div className={styles.periodYear}>
                    {lp.startYear}–{lp.endYear}
                  </div>
                  <div
                    className={styles.periodStemBranch}
                    style={{
                      color: getChartElementColor(
                        getStemElement(lp.stem),
                      ),
                    }}
                  >
                    {lp.stem}{lp.branch}
                  </div>
                  <div className={styles.periodTenGod}>{lp.tenGod}</div>
                  {lp.isCurrent && (
                    <div className={styles.periodCurrentLabel}>
                      ← 目前
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Section 5: Shen Sha & Kong Wang — hidden, see SHOW_SHENSHA_SECTION */}
      {SHOW_SHENSHA_SECTION && isVisible(5) && revealWrap(
        <div className={styles.section}>
          <h3 className={styles.sectionTitle}>神煞</h3>
          {data.allShenSha.length > 0 ? (
            <div className={styles.shenShaList}>
              {data.allShenSha.map((sha, i) => (
                <span
                  key={i}
                  className={`${styles.shenShaTag} ${styles.clickableCell}`}
                  onClick={() => handleElementClick("shensha", sha.name, sha.pillar)}
                >
                  {sha.name}（{PILLAR_LABELS[sha.pillar] || sha.pillar}·{sha.branch}）
                </span>
              ))}
            </div>
          ) : (
            <p style={{ color: "var(--text-secondary)", fontSize: "0.9rem" }}>
              此命盤無特殊神煞
            </p>
          )}

          {data.kongWang && data.kongWang.length > 0 && (
            <div style={{ marginTop: "1rem" }}>
              <span className={styles.kongWangText}>
                空亡：
                {data.kongWang.map((kw, i) => (
                  <span
                    key={i}
                    className={`${styles.kongWangBranch} ${styles.clickableCell}`}
                    onClick={() => {
                      // Kong wang pair can span multiple pillars; use first match
                      let kwPillar = 'day'; // default: derived from day pillar
                      for (const p of pillars) {
                        if (p.data.branch === kw) { kwPillar = p.key; break; }
                      }
                      handleElementClick('kong_wang', kw, kwPillar);
                    }}
                  >
                    {kw}
                    {i < data.kongWang.length - 1 ? "、" : ""}
                  </span>
                ))}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Loading placeholder for next section during staged reveal */}
      {isRevealing && visibleSections! < CHART_REVEAL_SECTIONS && !hideSections && (
        <div className={styles.revealPlaceholder} data-reveal-placeholder>
          <span className={styles.revealSpinner} />
          <span className={styles.revealMessage}>{REVEAL_MESSAGES[visibleSections!]}</span>
        </div>
      )}

      {/* Element Explanation Bottom Sheet (rendered via Portal inside component) */}
      {selectedElement && (
        <ElementExplanation
          isOpen={!!selectedElement}
          onClose={() => setSelectedElement(null)}
          elementType={selectedElement.elementType}
          value={selectedElement.value}
          pillar={selectedElement.pillar}
          pillarLabel={selectedElement.pillarLabel}
          godRoles={godRoles}
          fourPillars={fourPillarsPayload}
          purchase={purchase}
          gender={gender ?? "male"}
        />
      )}
    </div>
  );
}

// ============================================================
// Helpers for element color lookup
// ============================================================

const STEM_ELEMENT: Record<string, string> = {
  "甲": "木", "乙": "木", "丙": "火", "丁": "火", "戊": "土",
  "己": "土", "庚": "金", "辛": "金", "壬": "水", "癸": "水",
};

function getStemElement(stem: string): string {
  return STEM_ELEMENT[stem] || "土";
}

function getHiddenStemElement(stem: string): string {
  return STEM_ELEMENT[stem] || "土";
}

const BRANCH_ELEMENT: Record<string, string> = {
  "子": "水", "丑": "土", "寅": "木", "卯": "木",
  "辰": "土", "巳": "火", "午": "火", "未": "土",
  "申": "金", "酉": "金", "戌": "土", "亥": "水",
};

function getBranchElement(branch: string): string {
  return BRANCH_ELEMENT[branch] || "土";
}

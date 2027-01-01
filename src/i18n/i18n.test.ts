import { afterEach, describe, expect, it } from 'vitest';
import { setUnits } from '../units';
import { shareCaption } from '../share';
import type { Estimate } from '../types';
import {
  canvasFontStack,
  formatPlace,
  lang,
  localizeCountry,
  localizeDir,
  normalizeLocale,
  onLang,
  setLang,
  suggestedLang,
  t,
} from './index';

function makeEstimate(city = 'Tokyo', country = 'Japan'): Estimate {
  return {
    center: { lat: 35.68, lon: 139.69 },
    peakLogL: 0,
    radiusKm: 60,
    nearestCity: { name: city, country, lat: 35.68, lon: 139.69 },
    nearestCityKm: 20,
    feasibleAreaKm2: 12000,
    feasible: true,
    calibrated: [],
    pruned: [],
  };
}

afterEach(() => {
  setLang('en');
  setUnits('km');
});

describe('i18n', () => {
  it('defaults to English and notifies/unsubscribes listeners when switching locales', () => {
    expect(lang()).toBe('en');
    let calls = 0;
    const off = onLang(() => {
      calls++;
    });
    setLang('ja');
    expect(lang()).toBe('ja');
    expect(calls).toBe(1);
    setLang('ja');
    expect(calls).toBe(1);
    off();
    setLang('ko');
    expect(calls).toBe(1);
  });

  it('normalizes browser languages and keeps zh-Hant and zh-Hans separate', () => {
    expect(normalizeLocale('de')).toBe('de');
    expect(normalizeLocale('de-DE')).toBe('de');
    expect(normalizeLocale('de-AT')).toBe('de');
    expect(normalizeLocale('de-CH')).toBe('de');
    expect(normalizeLocale('ja-JP')).toBe('ja');
    expect(normalizeLocale('ko-KR')).toBe('ko');
    expect(normalizeLocale('zh-TW')).toBe('zh-Hant');
    expect(normalizeLocale('zh-HK')).toBe('zh-Hant');
    expect(normalizeLocale('zh-MO')).toBe('zh-Hant');
    expect(normalizeLocale('zh-Hant-SG')).toBe('zh-Hant');
    expect(normalizeLocale('zh-CN')).toBe('zh-Hans');
    expect(normalizeLocale('zh-SG')).toBe('zh-Hans');
    expect(normalizeLocale('zh')).toBe('zh-Hans');
    expect(normalizeLocale('fr-FR')).toBeNull();

    expect(suggestedLang(['de-DE', 'en-US'])).toBe('de');
    expect(suggestedLang(['ja-JP', 'en-US'])).toBe('ja');
    expect(suggestedLang(['zh-TW'])).toBe('zh-Hant');
    expect(suggestedLang(['zh-CN'])).toBe('zh-Hans');
    expect(suggestedLang(['ko'])).toBe('ko');
    expect(suggestedLang(['en-US', 'ja-JP'])).toBeNull();
    setLang('ko');
    expect(suggestedLang(['ja-JP'])).toBeNull();
  });

  it('uses distinct regional terminology between zh-Hans and zh-Hant', () => {
    setLang('zh-Hans');
    expect(t().serversLabel).toBe('服务器');
    expect(t().subtitle).toContain('网络延迟');
    expect(t().shareItems.save.title).toBe('保存图片');
    expect(t().shareItems.x.sub).toContain('剪贴板');

    setLang('zh-Hant');
    expect(t().serversLabel).toBe('伺服器');
    expect(t().subtitle).toContain('網路延遲');
    expect(t().shareItems.save.title).toBe('儲存圖片');
    expect(t().shareItems.x.sub).toContain('剪貼簿');
  });

  it('localizes countries, compass directions, and X share captions', () => {
    setLang('de');
    expect(localizeDir('NE')).toBe('NO');
    expect(localizeCountry('Germany')).toBe('Deutschland');
    expect(formatPlace('Munich', 'Germany')).toBe('München, Deutschland');
    expect(formatPlace('Vienna', 'Austria')).toBe('Wien, Österreich');
    expect(shareCaption(makeEstimate('Munich', 'Germany'))).toContain('München');

    setLang('ja');
    expect(localizeDir('NE')).toBe('北東');
    expect(localizeCountry('Japan')).toBe('日本');
    expect(localizeCountry('United States')).toContain('アメリカ');
    expect(shareCaption(makeEstimate('Tokyo', 'Japan'))).toContain('80 km以内');

    setLang('zh-Hant');
    expect(localizeDir('SW')).toBe('西南');
    expect(shareCaption(makeEstimate('Taipei', 'Taiwan'), 25)).toContain('25 km');

    setLang('ko');
    expect(localizeDir('SE')).toBe('남동쪽');
    expect(shareCaption(makeEstimate('Seoul', 'South Korea'), 18)).toContain('18 km');

    setLang('en');
    expect(localizeCountry('United States')).toBe('United States');
    expect(localizeDir('NE')).toBe('NE');
    expect(t().followOnX('demo').before).toBe('Follow ');

    setLang('ja');
    expect(localizeCountry('Myanmar')).not.toBe('Myanmar');
    expect(localizeCountry('Trinidad and Tobago')).not.toBe('Trinidad and Tobago');
    expect(localizeCountry('Bosnia and Herzegovina')).not.toBe('Bosnia and Herzegovina');
    expect(localizeCountry('Cabo Verde')).not.toBe('Cabo Verde');
    expect(localizeCountry('Reunion')).not.toBe('Reunion');
    expect(shareCaption(makeEstimate('Tokyo', 'Japan'))).toContain('Roughly Here');
  });

  it('uses short region names, deduplicates city-states, and uses locale-first font stacks', () => {
    setLang('en');
    expect(formatPlace('Singapore', 'Singapore')).toBe('Singapore');
    expect(formatPlace('Hong Kong', 'Hong Kong')).toBe('Hong Kong');
    expect(formatPlace('Tokyo', 'Japan')).toBe('Tokyo, Japan');
    expect(canvasFontStack('ja')).toContain('Hiragino Sans');
    expect(canvasFontStack('zh-Hans')).toContain('PingFang SC');
    expect(canvasFontStack('zh-Hant')).toContain('Microsoft JhengHei');
    expect(canvasFontStack('ko')).toContain('Apple SD Gothic Neo');

    for (const locale of ['ja', 'zh-Hans', 'zh-Hant', 'ko'] as const) {
      setLang(locale);
      const hk = localizeCountry('Hong Kong');
      const mo = localizeCountry('Macau');
      expect(hk.length).toBeLessThan(8);
      expect(hk).not.toContain('(');
      expect(mo.length).toBeLessThan(8);
      expect(mo).not.toContain('(');
      expect(formatPlace('Tokyo', 'Japan')).not.toContain(',');
    }
  });

  it('uses Taiwan zh-Hant terminology and grammatically complete composite strings', () => {
    setLang('zh-Hant');
    const tw = t();
    expect(tw.canvasAria3d).toContain('海底電纜');
    expect(tw.statDelay).toBe('近端延遲');
    expect(tw.gpsDeviceAcc('10', 'km')).toContain('精確度');
    expect(tw.failedDetail).toContain('內容封鎖程式');
    expect(tw.tipApproxLength).toBe('概估路徑長度');
    expect(tw.aboutCreditsData).toContain('城市夜景');
    expect(tw.aboutReadingP1).not.toContain('光纜');
    expect(tw.tipApproxLength).not.toContain('路由');
    expect(tw.findMoreOn.after).toBe('');
    expect(tw.aboutInspiredBy.after).toBe('');

    for (const locale of ['en', 'de', 'ja', 'zh-Hans', 'zh-Hant', 'ko'] as const) {
      setLang(locale);
      const s = t();
      const vpn = s.vpnRuledOutParts('1,200', 'km');
      const vpnText = `${vpn.before}Amsterdam${vpn.mid}${vpn.val}${vpn.after}`;
      expect(vpnText).toContain('Amsterdam');
      expect(vpnText).toContain('1,200 km');

      const follow = s.followOnX('demo');
      expect(`${follow.before}@demo${follow.sep}GitHub${follow.after}`).toContain('GitHub');

      const card = s.shareCardOf('Tokyo');
      expect(card).toContain('Tokyo');
      if (locale === 'ja' || locale === 'zh-Hans') expect(card).toContain('以内');
      if (locale === 'zh-Hant') expect(card).toContain('以內');
      if (locale === 'ko') expect(card).toContain('이내');

      const pin = s.pinFarParts('50', 'km', localizeDir('NE'), 'Tokyo');
      expect(`${pin.before}${pin.val}${pin.after}`).toContain('Tokyo');

      expect(s.noteCoarseTimer(100)).toContain('100');
      const exit = s.exitDelayNote(90, '8,000', 'km');
      expect(exit).toContain('90');
      expect(exit).toContain('8,000');
      expect(s.legendHardLimit.length).toBeGreaterThan(0);
    }
  });
});

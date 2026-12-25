/**
 * 官网浏览窗口的地址栏规则：把用户输入变成可以打开的网址。
 *
 * 只做纯字符串处理，preload 里注入的工具条和测试都用它，不用 Electron。
 */

'use strict';

const DEFAULT_URL = 'https://www.miguvideo.com/';
const SEARCH_URL = 'https://www.bing.com/search?q=';

/** 地址栏旁边的快捷入口 */
const QUICK = [
  { label: '咪咕首页', url: DEFAULT_URL },
  { label: '电视剧频道', url: 'https://www.miguvideo.com/p/channel/121d155c2ce74e9f96e7fa80b502d062' },
  { label: '搜狐视频', url: 'https://tv.sohu.com/' }
];

const MAX_URL = 4000;

/**
 * 地址栏输入 → 网址：
 * - 带 http(s):// 的原样打开，文字里夹着网址也能挑出来；
 * - 以 // 开头的补成 https；
 * - 只写了域名（miguvideo.com、www.miguvideo.com/xxx）的补成 https；
 * - 其他内容当成搜索词，用 Bing 搜。
 */
function normalizeAddress(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  if (text.length > MAX_URL) text = text.slice(0, MAX_URL);
  const hit = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (hit) return hit[0];
  if (text.startsWith('//')) return 'https:' + text;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/.test(text) && !/\s/.test(text)) return 'https://' + text;
  return SEARCH_URL + encodeURIComponent(text);
}

module.exports = { DEFAULT_URL, SEARCH_URL, MAX_URL, QUICK, normalizeAddress };

// 出典URLの本文変換の固定例。Cloud Run(Node)のfetcher、Workerのfetcher、共有のsource-textが
// 同じ応答から同じtextとcontent hashを作ることを、3か所のtestで同じ値に対して確かめる。
// 期待値は、変換処理を共有moduleへ移す前のNode fetcher(`src/lib/maintenance/source-fetcher.ts`)の出力。

export const SOURCE_HTML_FIXTURE = [
  '<!DOCTYPE html><html><head><title>出典 &amp; 記録</title><style>p { color: red; }</style></head>',
  '<body><!-- 注釈 --><h1>見出し&nbsp;&mdash;&#x1F600;</h1>',
  '<p data-x="a>b">本文\t\tテキスト &lt;tag&gt; &unknown; &#0;</p>',
  '<script type="text/javascript">document.write("<p>injected</p>")</script>',
  '<ul><li>一</li><li>二</li></ul><noscript>no script</noscript><br>改行<BR/>後</body></html>',
].join('\n');

export const SOURCE_HTML_TEXT = '出典 & 記録\n\n見出し —😀\n\n本文 テキスト <tag> &unknown; \uFFFD\n\n一\n\n二\n\n改行\n後';

export const SOURCE_HTML_HASH = '5e2d4eaec9d7969fae355d0859500a92c284f7ce995f721785245bee9ca72f64';

/** `日本語`のShift_JIS。charset指定で復号されることを確かめる。 */
export const SHIFT_JIS_BYTES = new Uint8Array([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]);

export const SHIFT_JIS_TEXT = '日本語';

export const SHIFT_JIS_HASH = '77710aedc74ecfa33685e33a6c7df5cc83004da1bdcef7fb280f5c2b2e97e0a5';

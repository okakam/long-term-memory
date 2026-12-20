// wrangler.jsoncの`rules`(Text)で、.sqlファイルを文字列としてimportする。
declare module '*.sql' {
  const sql: string;
  export default sql;
}

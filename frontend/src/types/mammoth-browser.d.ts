/** mammoth 只发布浏览器 UMD 包，官方不带 .d.ts，这里声明本工具链用到的最小签名 */
declare module 'mammoth/mammoth.browser.js' {
  export interface MammothMessage {
    type: string;
    message: string;
  }

  export interface MammothResult {
    value: string;
    messages: MammothMessage[];
  }

  export interface MammothApi {
    convertToMarkdown(input: { arrayBuffer: ArrayBuffer }): Promise<MammothResult>;
    extractRawText(input: { arrayBuffer: ArrayBuffer }): Promise<MammothResult>;
  }

  export const convertToMarkdown: MammothApi['convertToMarkdown'];
  export const extractRawText: MammothApi['extractRawText'];

  /** UMD 经打包器 interop 后也可能只挂在 default 上 */
  const api: MammothApi;
  export default api;
}

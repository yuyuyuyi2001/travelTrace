/**
 * 官方 @amap/amap-jsapi-loader 的最小模块声明。
 * 包本身不提供 2.0 类型契约，这里只声明“默认导出为 unknown 入口”，
 * 由 defaultLoader.ts 在运行时校验并收敛为自有接口。
 */
declare module '@amap/amap-jsapi-loader' {
  const AMapLoader: unknown;
  export default AMapLoader;
}

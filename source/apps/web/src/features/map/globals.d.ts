/**
 * 全局类型补充：高德安全代理配置。
 * 只声明我们实际设置的 serviceHost；安全密钥（securityJsCode）不在此暴露，
 * 也绝不由前端设置。
 */
interface Window {
  _AMapSecurityConfig?: {
    serviceHost?: string;
  };
}

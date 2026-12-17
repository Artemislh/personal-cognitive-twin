// Versionable shape used by the owner-only ledger and the local backup validator.
export const METRIC_KEY='~probe-metric-', METRIC_TITLE='问法纠错验证统计';
const metricCounts=x=>Array.isArray(x)&&x.length===2&&x.every(n=>Number.isSafeInteger(n)&&n>=0&&n<=6);
const metricCase=x=>x&&Object.keys(x).sort().join(',')==='changed,current,without'&&
  typeof x.changed==='boolean'&&metricCounts(x.without)&&metricCounts(x.current);
export function probeMetricShape(x){
  return !!x&&Object.keys(x).sort().join(',')==='activation,control,held'&&
    Number.isSafeInteger(x.activation)&&x.activation>0&&metricCase(x.held)&&metricCase(x.control);
}

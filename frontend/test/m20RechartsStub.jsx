export function ResponsiveContainer({ children }) { return <div data-testid="responsive-chart">{children}</div>; }
function Chart({ children, data, ...props }) { return <svg role="img" aria-label={props["aria-label"] || "analytics chart"} data-points={data?.length || 0}>{children}</svg>; }
export const BarChart = Chart;
export const LineChart = Chart;
export function CartesianGrid() { return null; }
export function Tooltip() { return null; }
export function XAxis() { return null; }
export function YAxis() { return null; }
export function Bar() { return null; }
export function Line() { return null; }

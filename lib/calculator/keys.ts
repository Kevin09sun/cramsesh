/** The keypad: what is printed on and above each key. */

export interface Key {
	id: string;
	label: string;
	/** Blue, above left: with 2nd. */
	second?: string;
	/** Green, above right: with ALPHA. */
	alpha?: string;
	look: "gray" | "dark" | "white" | "second" | "alpha";
	/** What getKey reports: row, then position in the row. */
	code: number;
	/** Said by a screen reader when the label is a symbol. */
	name?: string;
}
const key = (id: string, code: number, look: Key["look"], label: string, second?: string, alpha?: string, name?: string): Key => ({ id, code, look, label, second, alpha, name });

export const KEYS: Key[] = [
	key("y=", 11, "gray", "y=", "stat plot", "f1"), key("window", 12, "gray", "window", "tblset", "f2"), key("zoom", 13, "gray", "zoom", "format", "f3"), key("trace", 14, "gray", "trace", "calc", "f4"), key("graph", 15, "gray", "graph", "table", "f5"),
	key("2nd", 21, "second", "2nd"), key("mode", 22, "dark", "mode", "quit"), key("del", 23, "dark", "del", "ins"),
	key("alpha", 31, "alpha", "alpha", "A-lock"), key("x", 32, "dark", "X,T,θ,n", "link", "n/d"), key("stat", 33, "dark", "stat", "list"),
	key("math", 41, "dark", "math", "test", "A"), key("apps", 42, "dark", "apps", "angle", "B"), key("prgm", 43, "dark", "prgm", "draw", "C"), key("vars", 44, "dark", "vars", "distr"), key("clear", 45, "dark", "clear"),
	key("inv", 51, "dark", "x⁻¹", "matrix", "D", "reciprocal"), key("sin", 52, "dark", "sin", "sin⁻¹", "E"), key("cos", 53, "dark", "cos", "cos⁻¹", "F"), key("tan", 54, "dark", "tan", "tan⁻¹", "G"), key("^", 55, "dark", "^", "π", "H", "to the power of"),
	key("sq", 61, "dark", "x²", "√", "I", "squared"), key(",", 62, "dark", ",", "EE", "J", "comma"), key("(", 63, "dark", "(", "{", "K", "open bracket"), key(")", 64, "dark", ")", "}", "L", "close bracket"), key("÷", 65, "gray", "÷", "e", "M", "divide"),
	key("log", 71, "dark", "log", "10ˣ", "N"), key("7", 72, "white", "7", "u", "O"), key("8", 73, "white", "8", "v", "P"), key("9", 74, "white", "9", "w", "Q"), key("×", 75, "gray", "×", "[", "R", "times"),
	key("ln", 81, "dark", "ln", "eˣ", "S"), key("4", 82, "white", "4", "L4", "T"), key("5", 83, "white", "5", "L5", "U"), key("6", 84, "white", "6", "L6", "V"), key("−", 85, "gray", "−", "]", "W", "minus"),
	key("sto", 91, "dark", "sto→", "rcl", "X", "store"), key("1", 92, "white", "1", "L1", "Y"), key("2", 93, "white", "2", "L2", "Z"), key("3", 94, "white", "3", "L3", "θ"), key("+", 95, "gray", "+", "mem", "\"", "plus"),
	key("on", 101, "dark", "on", "off"), key("0", 102, "white", "0", "catalog", "␣"), key(".", 103, "white", ".", "i", ":", "decimal point"), key("neg", 104, "white", "(−)", "ans", "?", "negative"), key("enter", 105, "gray", "enter", "entry", "solve"),
];
/** Where the arrows sit: after DEL and STAT, over two rows. */
export const ARROWS: Key[] = [key("up", 25, "gray", "▲", undefined, undefined, "up"), key("left", 24, "gray", "◀", undefined, undefined, "left"), key("right", 26, "gray", "▶", undefined, undefined, "right"), key("down", 34, "gray", "▼", undefined, undefined, "down")];
export const KEY_CODES: Record<string, number> = Object.fromEntries([...KEYS, ...ARROWS].map((k) => [k.id, k.code]));

/** Names that can be spelled out on a computer keyboard before "(". */
export const TYPED_FUNCTIONS: Record<string, string> = {
	sin: "sin(", cos: "cos(", tan: "tan(", asin: "sin⁻¹(", acos: "cos⁻¹(", atan: "tan⁻¹(", arcsin: "sin⁻¹(", arccos: "cos⁻¹(", arctan: "tan⁻¹(", sinh: "sinh(", cosh: "cosh(", tanh: "tanh(",
	ln: "ln(", log: "log(", abs: "abs(", round: "round(", int: "int(", min: "min(", max: "max(", gcd: "gcd(", lcm: "lcm(", sum: "sum(", mean: "mean(", median: "median(", seq: "seq(", dim: "dim(", rand: "randInt(", not: "not(",
	normalcdf: "normalcdf(", normalpdf: "normalpdf(", invnorm: "invNorm(", invt: "invT(", tcdf: "tcdf(", tpdf: "tpdf(", binompdf: "binompdf(", binomcdf: "binomcdf(", poissonpdf: "poissonpdf(", poissoncdf: "poissoncdf(", geometpdf: "geometpdf(", geometcdf: "geometcdf(",
};

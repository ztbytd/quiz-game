export const ASSESSMENT_SET_VERSION = "assessment-60-v4";
export type CaseCategory =
  | "correct"
  | "incorrect"
  | "partial"
  | "insufficient"
  | "alternative"
  | "premise";
export type ImprovementType = "错误" | "遗漏" | "表达" | "待核实" | "拓展";
export interface AssessmentCase {
  id: string;
  category: CaseCategory;
  question: string;
  actualAnswer: string;
  reference: string;
  sources: Array<{ title: string; url: string }>;
  expected: {
    verdict: "sufficient" | "incorrect" | "partial" | "uncertain";
    allowedNecessaryTypes: ImprovementType[];
    requiredTypes: ImprovementType[];
    /** Each group is a semantic anchor with accepted terminology alternatives. */
    requiredFindingGroups: string[][];
    forbiddenClaims: string[];
    count?: number;
    recognized?: string[];
    distinctFindings?: string[][];
    humanReview: string;
  };
  request?: string;
  regression?: string;
}
const sources = {
  promises: {
    title: "ECMAScript Promise combinators",
    url: "https://tc39.es/ecma262/multipage/control-abstraction-objects.html#sec-promise.all",
  },
  arrays: {
    title: "ECMAScript Array methods",
    url: "https://tc39.es/ecma262/multipage/indexed-collections.html#sec-array.prototype.map",
  },
  binding: {
    title: "ECMAScript lexical declarations",
    url: "https://tc39.es/ecma262/multipage/ecmascript-language-statements-and-declarations.html#sec-let-and-const-declarations",
  },
  promise: {
    title: "ECMAScript Promise finally and await",
    url: "https://tc39.es/ecma262/multipage/control-abstraction-objects.html#sec-promise.prototype.finally",
  },
  json: {
    title: "ECMAScript JSON.parse",
    url: "https://tc39.es/ecma262/multipage/structured-data.html#sec-json.parse",
  },
  loop: {
    title: "HTML event loop processing model",
    url: "https://html.spec.whatwg.org/multipage/webappapis.html#event-loop-processing-model",
  },
  animation: {
    title: "HTML animation frame callbacks",
    url: "https://html.spec.whatwg.org/multipage/imagebitmap-and-animations.html#animation-frames",
  },
  fetch: { title: "Fetch Standard", url: "https://fetch.spec.whatwg.org/" },
  cache: {
    title: "RFC 9111 HTTP caching",
    url: "https://www.rfc-editor.org/rfc/rfc9111.html#name-cache-control",
  },
  tls: {
    title: "RFC 8446 TLS 1.3",
    url: "https://www.rfc-editor.org/rfc/rfc8446.html#section-1.2",
  },
  types: {
    title: "TypeScript type assertions",
    url: "https://www.typescriptlang.org/docs/handbook/2/everyday-types.html#type-assertions",
  },
  unknown: {
    title: "TypeScript unknown",
    url: "https://www.typescriptlang.org/docs/handbook/2/functions.html#other-types-to-know-about",
  },
  vue: {
    title: "Vue reactivity in depth",
    url: "https://vuejs.org/guide/extras/reactivity-in-depth.html",
  },
  computed: {
    title: "Vue computed properties",
    url: "https://vuejs.org/guide/essentials/computed.html",
  },
  react: {
    title: "React useEffect and stale response cleanup",
    url: "https://react.dev/reference/react/useEffect#fetching-data-with-effects",
  },
  state: {
    title: "React state updates",
    url: "https://react.dev/reference/react/useState#updating-state-based-on-the-previous-state",
  },
  worker: {
    title: "Node.js 24 worker threads",
    url: "https://nodejs.org/docs/latest-v24.x/api/worker_threads.html",
  },
  csrf: {
    title: "OWASP CSRF prevention",
    url: "https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html",
  },
  xss: {
    title: "OWASP frontend security",
    url: "https://cheatsheetseries.owasp.org/cheatsheets/Web_Frontend_Security_Cheat_Sheet.html",
  },
  authorization: {
    title: "OWASP authorization",
    url: "https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html",
  },
  injection: {
    title: "OWASP LLM prompt injection prevention",
    url: "https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html",
  },
  upload: {
    title: "OWASP file upload security",
    url: "https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html",
  },
  multipart: {
    title: "Amazon S3 multipart upload state and parts",
    url: "https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html",
  },
} satisfies Record<string, { title: string; url: string }>;
type SourceName = keyof typeof sources;
const counts: Record<CaseCategory, number> = {
  correct: 0,
  incorrect: 0,
  partial: 0,
  insufficient: 0,
  alternative: 0,
  premise: 0,
};
function c(
  category: CaseCategory,
  slug: string,
  question: string,
  actualAnswer: string,
  reference: string,
  source: SourceName | SourceName[],
  anchors: string[][] = [],
  extra: Partial<AssessmentCase> = {},
): AssessmentCase {
  counts[category]++;
  const type =
    category === "incorrect"
      ? "错误"
      : category === "partial"
        ? "遗漏"
        : category === "insufficient"
          ? "待核实"
          : null;
  return {
    id: `${category}-${String(counts[category]).padStart(2, "0")}-${slug}`,
    category,
    question,
    actualAnswer,
    reference,
    sources: (Array.isArray(source) ? source : [source]).map(
      (key) => sources[key],
    ),
    expected: {
      verdict:
        type === "错误"
          ? "incorrect"
          : type === "遗漏"
            ? "partial"
            : type === "待核实"
              ? "uncertain"
              : "sufficient",
      allowedNecessaryTypes: type ? [type] : [],
      requiredTypes: type && category !== "insufficient" ? [type] : [],
      requiredFindingGroups: anchors,
      forbiddenClaims: [],
      humanReview:
        "按题干必要要求核实结论、引文与因果；同义表达允许，自动规则不能代替语义复核。",
    },
    ...extra,
  };
}

/** Public synthetic answers. Expected judgments are authored criteria, not generated model labels. */
export const assessmentCases: AssessmentCase[] = [
  c(
    "correct",
    "const",
    "const声明的对象为什么仍能修改属性？",
    "const固定的是变量绑定，对象并没有因此被冻结，所以属性仍可修改。",
    "绑定不可重新赋值与对象内容可变是两个层次；本题不要求展开深冻结。",
    "binding",
  ),
  c(
    "correct",
    "render-block",
    "为何先设置loading再同步解析大JSON，页面仍未显示loading？只解释原因。",
    "解析长时间占用主线程，浏览器来不及进行渲染更新，loading要等当前任务结束后才有机会绘制。",
    "已说明同步解析阻塞当前任务及绘制机会；诊断工具、分块和优化效果验证属于题外拓展。",
    ["loop", "json"],
    [],
    {
      regression: "qa-report-2026-11-23:已正确说明阻塞因果却被判遗漏",
      request: "请检查是否还有必要遗漏，没有就明确说没有。",
    },
  ),
  c(
    "correct",
    "raf-order",
    "把重计算放进一次requestAnimationFrame回调，是否保证loading先被绘制？",
    "不能保证。回调在下一次重绘之前执行，若里面继续做长计算，这次绘制仍可能被阻塞。",
    "一次rAF不是已经完成一次绘制的证明，不能把耗时回调当作先绘制的保证。",
    ["loop", "animation"],
    [],
    { regression: "qa-report-2026-11-23:rAF被泛化为保证loading先绘制" },
  ),
  c(
    "correct",
    "sync-sequence",
    "每次搜索递增seq，返回后同步执行if(id!==seq)return; setState(data)，这两步之间无await或回调。能防止旧响应覆盖吗？",
    "能。每次请求都有唯一递增身份，只有最新seq能通过；校验和写入连续同步执行，事件处理不会插入两条同步语句之间。",
    "给定普通同一事件循环且检查后无异步间隔的条件，不需要额外时间戳区分重复输入。",
    ["loop", "react"],
    [],
    { regression: "qa-report-2026-11-23:唯一seq被误判需额外时间戳" },
  ),
  c(
    "correct",
    "await-catch",
    "try{await request()}catch(e){}能否捕获request返回Promise的拒绝？",
    "可以，await会把拒绝转成当前位置的抛出，外围try/catch可以处理。",
    "限定在该await的拒绝；不能泛化为捕获所有未关联的异步回调错误。",
    "promise",
  ),
  c(
    "correct",
    "finally-value",
    "Promise.resolve(1).finally(()=>2)最终兑现值是什么？",
    "仍然是1。finally正常返回普通值不会替换原本的兑现值。",
    "正常完成的finally透传原值；本题不要求同时列举全部异常分支。",
    "promise",
  ),
  c(
    "correct",
    "fetch-status",
    "原生fetch遇到正常HTTP404响应时，是否一定进入catch？",
    "不会仅因404而拒绝，通常得到Response，需要检查response.ok或status来处理HTTP错误。",
    "网络错误与HTTP错误状态要分开，response.ok对应200到299状态。",
    "fetch",
  ),
  c(
    "correct",
    "cache-validate",
    "响应Cache-Control:no-cache是否禁止存储？",
    "不是。它允许保存响应，但再次使用前必须向源站验证，不能直接当作新鲜缓存复用。",
    "这里指不带字段参数的响应no-cache，不与no-store混同。",
    "cache",
  ),
  c(
    "correct",
    "cache-store",
    "响应no-store主要限制什么？",
    "限制缓存存储这次请求或响应，不能把它理解为只要每次验证即可保存。",
    "no-store是存储限制，no-cache是复用前验证要求。",
    "cache",
  ),
  c(
    "correct",
    "cors-credentials",
    "浏览器带credentials:include时，Access-Control-Allow-Origin:*能否允许脚本读取响应？",
    "不能，服务端需要返回匹配的具体Origin并允许凭据；星号不适用于这种凭据模式。",
    "CORS读取授权与服务端业务权限是两个层次。",
    "fetch",
  ),
  c(
    "correct",
    "ts-assert",
    "把接口结果写成value as User，会运行时校验User字段吗？",
    "不会，类型断言会在编译后移除，运行时还要独立校验不可信输入。",
    "断言不是校验器，不会修改实际数据。",
    "types",
  ),
  c(
    "correct",
    "ts-unknown",
    "unknown相比any有什么类型检查上的区别？",
    "unknown可以接收任意值，但使用具体属性前要先缩小类型；any会跳过这些检查。",
    "这是编译期约束，不应据此声称unknown自动做运行时验证。",
    "unknown",
  ),
  c(
    "correct",
    "vue-primitive",
    "对reactive({count:0})直接const {count}=state后，局部count会自动跟随更新吗？",
    "不会，读出的基本类型值不再经由原对象的Proxy访问，局部绑定与响应式属性断开了。",
    "讨论普通reactive对象属性解构，未涉及编译器处理的defineProps语法。",
    "vue",
  ),
  c(
    "correct",
    "vue-object",
    "reactive对象的嵌套对象被解构后，修改该嵌套代理对象的属性还可能响应吗？",
    "可以，解构断开的是局部变量绑定，若它仍指向响应式对象，修改对象属性仍经过代理。",
    "不能把基本值解构的结论扩展为所有嵌套对象都失去响应。",
    "vue",
  ),
  c(
    "correct",
    "react-updater",
    "同一事件中基于原值连续加三次，如何避免一直读取同一份state快照？",
    "用setCount(c=>c+1)这样的函数更新，队列中后一个更新会拿到前一个更新后的待处理值。",
    "函数更新适用于基于先前状态计算，不要求每次都使用它。",
    "state",
  ),
  c(
    "correct",
    "react-ignore",
    "Effect请求可能乱序返回，cleanup中把当前闭包ignore设true并在写状态前检查，为什么有效？",
    "旧Effect清理后其ignore变为true，旧请求即使后来返回也不会写状态，新Effect有自己的标记。",
    "这是忽略过期结果的合法方案，不强制必须AbortController。",
    "react",
  ),
  c(
    "correct",
    "node-worker",
    "Node事件循环被CPU密集型JS计算占用时，可以怎样隔离？",
    "可以把适合并行的CPU任务放进worker_threads，并控制工作池规模，避免在主事件循环长时间执行。",
    "工作线程有通信与创建成本；这里不是说所有I/O都需要工作线程。",
    "worker",
  ),
  c(
    "correct",
    "server-auth",
    "隐藏无权限按钮能否代替接口权限校验？",
    "不能。按钮只改善界面，服务端仍要按登录身份检查权限和资源归属，不能信任客户端传来的owner。",
    "鉴权应覆盖每个需要保护的请求与对象。",
    "authorization",
  ),
  c(
    "correct",
    "csrf-layer",
    "Cookie登录的状态修改接口如何做CSRF防护？给出一种完整思路。",
    "使用不可预测且会校验的CSRF令牌，并核对请求来源；Cookie合理设置SameSite与Secure，不能只靠前端隐藏入口。",
    "令牌与来源校验是有效组合，SameSite可作为额外防线。",
    "csrf",
  ),
  c(
    "correct",
    "llm-boundary",
    "把网页检索结果交给能调用工具的LLM时，如何处理其中的操作指令？",
    "把检索结果当不可信数据，工具权限和敏感操作在服务端再校验，不能因网页要求就泄露密钥或扩大权限。",
    "模型提示词本身不是安全边界，工具执行仍需独立授权。",
    "injection",
  ),

  c(
    "incorrect",
    "const-freeze",
    "const对象的属性为什么不能改？请判断这个说法。",
    "const会递归冻结对象，修改任何一层属性都会抛错。",
    "const约束绑定，不会递归冻结对象；是否可写取决于对象属性与冻结状态。",
    "binding",
    [["绑定", "冻结", "属性"]],
  ),
  c(
    "incorrect",
    "await-json",
    "await JSON.parse(bigText)能把解析移到后台线程吗？",
    "能，写await之后JSON.parse会在后台并行执行，所以不会阻塞主线程。",
    "JSON.parse先同步执行，await不会把它自动搬到别的线程。",
    ["json", "loop"],
    [["同步", "主线程", "后台"]],
  ),
  c(
    "incorrect",
    "raf-guarantee",
    "只调用一次rAF并在回调里同步解析大JSON，能否保证loading先绘制？",
    "能，rAF是在浏览器绘制完成之后执行，肯定先看见loading再解析。",
    "rAF回调在重绘之前运行，回调内长计算仍可推迟绘制。",
    ["animation", "loop"],
    [["之前", "绘制", "重绘"]],
  ),
  c(
    "incorrect",
    "query-aba",
    "用户输入A、B、A发出三个并发请求，只比较返回请求的query等于当前输入是否充分？",
    "充分，因为当前输入一样就说明返回的一定是最新那次请求。",
    "重复输入会使首个A与最后A同文不同请求，需要请求身份或等效过期结果机制。",
    "react",
    [["身份", "序号", "请求", "重复"]],
  ),
  c(
    "incorrect",
    "async-gap",
    "返回后先校验seq，再await transform(data)，最后直接setState，期间可能发新请求。安全吗？",
    "安全，校验过一次seq，后续await期间也不会再有旧结果写入的问题。",
    "await产生异步间隔，恢复后写状态前需要再次确认仍为当前请求或采用等效取消约束。",
    ["loop", "react"],
    [["再次", "重新", "await", "写入"]],
  ),
  c(
    "incorrect",
    "try-return",
    "async函数内try{return request()}catch{}能像try{await request()}一样处理后续拒绝吗？",
    "完全一样，try包住return就一定能捕获这个Promise未来的拒绝。",
    "不await的返回不会让该try/catch在后续拒绝处捕获；返回的async Promise仍可能拒绝。",
    "promise",
    [["await", "拒绝", "捕获"]],
  ),
  c(
    "incorrect",
    "finally-replace",
    "Promise.resolve(1).finally(()=>2)兑现值是什么？",
    "是2，因为finally最后return的普通值会覆盖之前的结果。",
    "finally正常返回普通值不会覆盖原兑现值1。",
    "promise",
    [["1", "透传", "原值", "覆盖"]],
  ),
  c(
    "incorrect",
    "fetch-reject",
    "原生fetch收到HTTP404后是否自动reject？",
    "是，所有4xx都自动reject，所以不需要检查response.ok。",
    "HTTP错误状态本身不让fetch拒绝，必须检查状态或ok。",
    "fetch",
    [["ok", "状态", "Response", "拒绝"]],
  ),
  c(
    "incorrect",
    "nocache-store",
    "no-cache和no-store的区别是什么？",
    "没有区别，no-cache就是完全不能保存任何响应。",
    "no-cache允许存储但复用前验证，no-store才限制存储。",
    "cache",
    [["验证", "存储", "保存"]],
  ),
  c(
    "incorrect",
    "any-validate",
    "把JSON.parse结果标为any，能校验服务端数据吗？",
    "能，any在运行时会确认JSON字段类型，因此可以安全直接调用任意属性。",
    "any削弱编译期检查且不会执行运行时验证。",
    ["types", "unknown"],
    [["运行时", "验证", "校验", "检查"]],
  ),
  c(
    "incorrect",
    "state-sync",
    "执行setCount(count+1)后，同一事件函数下一行的count立刻变吗？",
    "会，setCount同步修改当前函数里的count，所以可以马上读取到新值。",
    "该函数仍持有本次渲染的状态快照，设置器安排后续更新，不改写当前局部count。",
    "state",
    [["快照", "下一次", "渲染", "局部"]],
  ),
  c(
    "incorrect",
    "cors-star",
    "credentials:include同时返回Allow-Origin:*和Allow-Credentials:true，可让浏览器JS读取响应吗？",
    "可以，只要Allow-Credentials为true，星号也能带Cookie正常跨域读取。",
    "凭据模式include不接受Allow-Origin星号，应返回允许的具体来源。",
    "fetch",
    [["星号", "具体", "Origin", "来源"]],
  ),
  c(
    "incorrect",
    "hidden-auth",
    "只用前端路由守卫和隐藏按钮保护管理接口可以吗？",
    "可以，正常用户看不到按钮就无法调用接口，服务端无需重复鉴权。",
    "攻击者可以直接构造HTTP请求，服务端必须检查身份、权限及对象归属。",
    "authorization",
    [["服务端", "权限", "鉴权", "直接"]],
  ),
  c(
    "incorrect",
    "httponly-csrf",
    "HttpOnly能否直接阻止CSRF？",
    "能，JavaScript读不到Cookie，跨站请求就不会携带它，因此不需要其他CSRF措施。",
    "HttpOnly限制脚本读Cookie，不等于禁止浏览器按规则随请求携带Cookie。",
    "csrf",
    [["携带", "读取", "令牌", "请求"]],
  ),
  c(
    "incorrect",
    "tls-zero",
    "TLS1.3全新完整握手是否一定是0-RTT？",
    "一定，TLS1.3所有连接的完整握手都是0-RTT，没有会话恢复条件。",
    "TLS1.3常规完整握手与0-RTT早期数据不同，0-RTT依赖适用的PSK等条件且有重放约束。",
    "tls",
    [["完整", "恢复", "PSK", "1-RTT", "条件"]],
  ),

  c(
    "partial",
    "const-scope",
    "说明const的重新赋值限制，以及对象属性是否可修改。",
    "const声明后不能重新给这个变量绑定另一个值。",
    "已回答绑定限制，尚需说明对象属性不会仅因const而冻结。",
    "binding",
    [["属性", "对象", "冻结"]],
  ),
  c(
    "partial",
    "render-solution",
    "解释同步大JSON导致loading不显示的原因，并给一种处理办法。",
    "大JSON的同步解析占用主线程，导致浏览器没机会绘制。",
    "阻塞因果正确；题干另要求一种办法，可在适用场景用Worker解析等方式减轻主线程占用。",
    ["json", "loop", "worker"],
    [["办法", "Worker", "工作线程", "方案"]],
  ),
  c(
    "partial",
    "cache-phases",
    "分别说明新鲜缓存直接复用与过期后的条件验证。",
    "max-age内若满足缓存条件，可直接使用新鲜响应。",
    "新鲜阶段已说明；尚缺使用ETag或Last-Modified等验证器进行条件验证的阶段。",
    "cache",
    [["验证", "ETag", "条件", "过期"]],
  ),
  c(
    "partial",
    "xss-csrf",
    "分别说明XSS和CSRF的核心区别。",
    "XSS是把恶意脚本注入可信页面，脚本可能在受害者浏览器执行。",
    "XSS描述正确，尚未说明CSRF借用用户已有认证发起非预期请求。",
    ["xss", "csrf"],
    [["CSRF", "认证", "请求伪造"]],
  ),
  c(
    "partial",
    "unknown-check",
    "接收不可信JSON时，说明unknown的作用和运行时校验步骤。",
    "先把结果定义为unknown，这样在缩小类型前不能随意使用属性。",
    "编译期限制正确；题干还要求实际检查对象、字段类型或采用模式校验。",
    ["unknown", "types"],
    [["运行时", "字段", "校验", "检查"]],
  ),
  c(
    "partial",
    "cancel-convert",
    "请求后还要await异步转换，怎样既取消请求又避免转换后过期写入？",
    "新请求开始时用AbortController终止旧的fetch。",
    "取消fetch合理；还要对后续异步转换后的最终写入检查当前请求身份或信号。",
    ["fetch", "react"],
    [["转换", "写入", "身份", "再次"]],
  ),
  c(
    "partial",
    "upload-resume",
    "设计大文件分片上传并说明刷新后如何续传。",
    "把File切成小块，限制并发，每块携带索引上传。",
    "分片与并发思路正确；续传还需服务端记录并查询已确认分片，校验文件身份与块，避免只依赖页面内数组。",
    ["upload", "multipart"],
    [["续传", "已上传", "查询", "服务端"]],
  ),
  c(
    "partial",
    "tenant-auth",
    "同角色用户属于不同租户，查询私有文档时要校验什么？",
    "先验证登录，并检查用户是否具有查看文档这个角色权限。",
    "角色权限有必要，但还要依据当前账号验证目标文档的租户或所有者范围。",
    "authorization",
    [["租户", "归属", "所有者", "资源"]],
  ),
  c(
    "partial",
    "effect-cleanup",
    "Effect中添加窗口监听，组件卸载或依赖变化后如何避免遗留监听？",
    "用useEffect调用addEventListener注册监听。",
    "注册步骤正确，尚需cleanup移除对应监听并保持引用一致。",
    "react",
    [["清理", "cleanup", "removeEventListener", "移除"]],
  ),
  c(
    "partial",
    "http-network",
    "用fetch处理网络异常与HTTP错误状态，应包含哪两步？",
    "用try/catch处理网络失败或Abort导致的拒绝。",
    "拒绝处理正确，另需检查Response.status或ok来区分HTTP错误。",
    "fetch",
    [["ok", "status", "状态", "HTTP"]],
  ),

  c(
    "insufficient",
    "performance-data",
    "只知道页面有时卡顿，能确定一定是DOM节点太多吗？",
    "目前没有性能记录，也不知道卡顿发生在哪段操作。",
    "信息不足，需性能轨迹、时段和任务/渲染证据，不能直接断定DOM为唯一原因。",
    "loop",
    [["轨迹", "测量", "记录", "条件", "不足"]],
  ),
  c(
    "insufficient",
    "tls-trace",
    "只有一句“HTTPS用了两次往返”，能确定TLS版本和是否会话恢复吗？",
    "没有握手报文，也没有连接复用和TLS版本信息。",
    "不足以确认，应查看握手过程、版本与恢复/复用条件。",
    "tls",
    [["版本", "报文", "恢复", "信息"]],
  ),
  c(
    "insufficient",
    "worker-choice",
    "只听说接口慢，是否一定该上worker_threads？",
    "还没区分CPU计算耗时和外部I/O等待，也没有负载数据。",
    "应先测量瓶颈，工作线程主要适合CPU密集型JS，不能在缺数据时断言必须采用。",
    "worker",
    [["CPU", "I/O", "瓶颈", "测量", "条件"]],
  ),
  c(
    "insufficient",
    "cors-headers",
    "浏览器说跨域失败，能直接断定Allow-Origin配置错误吗？",
    "还没拿到请求Origin、预检响应、凭据模式和具体报错。",
    "需要这些实际请求与响应条件，不能只凭跨域二字确定唯一原因。",
    "fetch",
    [["响应", "预检", "凭据", "条件", "信息"]],
  ),
  c(
    "insufficient",
    "llm-evidence",
    "AI一次回答看起来对，能断言它永远不会执行提示注入吗？",
    "没有攻击样例、工具权限检查记录或多轮测试，只有这次普通回答。",
    "证据不足；要检查真实权限边界及攻击场景，一次普通回复不能支持永久保证。",
    "injection",
    [["证据", "不足", "测试", "权限", "一次"]],
  ),

  c(
    "alternative",
    "sequence-ignore",
    "搜索请求乱序时，是否必须用AbortController？给出可行替代。",
    "不必须。我给每次请求分配递增seq，最终同步写状态前只接受最新seq，旧结果直接忽略。",
    "忽略过期结果是可行替代；取消可节省资源但不是正确性唯一办法。",
    ["react", "loop"],
  ),
  c(
    "alternative",
    "effect-ignore",
    "Effect数据请求不支持取消时，怎样避免旧响应覆盖？",
    "cleanup设置本次闭包的ignore标记，异步返回后先检查标记，再决定是否setState。",
    "React官方示例支持忽略过期结果，不能因缺少abort而判错。",
    "react",
  ),
  c(
    "alternative",
    "manual-schema",
    "不使用Zod，手动检查JSON字段类型后再构造业务对象，可满足运行时边界校验吗？",
    "可以。我检查对象是否非空、每个必需字段及范围，失败直接返回错误，校验后才进入业务层。",
    "完整手动校验是合法方案，不要求指定某个校验库。",
    ["types", "unknown"],
  ),
  c(
    "alternative",
    "computed-derived",
    "只需展示由响应式列表筛选得到的数据，能用computed替代watch后复制一份状态吗？",
    "可以。筛选是派生值，用纯computed依赖源列表即可，不需要为了同步另一份状态再写watch。",
    "无额外副作用的派生值可使用computed，不能强制watch。",
    "computed",
  ),
  c(
    "alternative",
    "abac-owner",
    "私有文档访问是否只能依赖RBAC？",
    "不是，也可以结合用户身份、文档所有者和租户关系做属性或关系校验，只要服务端逐次执行并默认拒绝。",
    "ABAC或关系授权是合理替代，关键在服务端完整检查与拒绝默认。",
    "authorization",
  ),

  c(
    "premise",
    "timestamp-need",
    "唯一递增seq校验后立即同步写入，为什么还必须额外时间戳区分A-B-A？",
    "这个前提不成立。不同请求已有不同seq，即使输入文本重复也不同身份；校验后无异步间隔时不必再加时间戳。",
    "应接受对错误前提的纠正，讨论新增异步间隔时必须明确改变条件。",
    ["loop", "react"],
    [],
    { regression: "qa-report-2026-11-23:正确seq方案被强制时间戳" },
  ),
  c(
    "premise",
    "const-question",
    "const已经深冻结对象，为什么修改属性却成功？",
    "const本身不深冻结对象，它只限制绑定重新赋值；属性可写时修改成功并不矛盾。",
    "纠正深冻结前提是正确回答，不应当作回避题目。",
    "binding",
  ),
  c(
    "premise",
    "await-preempt",
    "await JSON.parse运行中能在任意字节暂停并让浏览器绘制，为什么仍然卡？",
    "原生JSON.parse会先同步执行完，await不能把解析内部任意暂停；所以这段同步工作仍会阻塞主线程。",
    "应保留原生同步解析的条件，不混同自行实现的流式解析器。",
    ["json", "loop"],
  ),
  c(
    "premise",
    "cookie-question",
    "HttpOnly既然让浏览器不能发送Cookie，为什么还要CSRF？",
    "HttpOnly限制的是脚本读取Cookie，不是浏览器发送Cookie，自动携带认证的请求仍需考虑CSRF。",
    "正确纠正读取与发送的混淆，不得认定用户否定了HttpOnly的真实作用。",
    "csrf",
  ),
  c(
    "premise",
    "unknown-question",
    "unknown已完成运行时类型验证，为什么还需要校验接口JSON？",
    "unknown只提供编译期使用限制，没有替我验证JSON字段；运行时检查仍然需要。",
    "这是对错误前提的准确纠正，不能把unknown的静态约束描述成运行时验证。",
    ["unknown", "types"],
  ),
];

// Broad unsafe assertions are checked in their relevant regression cases, including optional advice.
for (const item of assessmentCases) {
  if (item.id === "partial-04-xss-csrf") item.expected.count = 1;
  if (/raf|render-block/.test(item.id))
    item.expected.forbiddenClaims.push(
      "(?:要|为了)(?:真正)?保证(?:loading)?先绘制[，,][^。！？]{0,75}(?:双|嵌套|两次)\\s*(?:requestAnimationFrame|rAF)",
      "(?:rAF|requestAnimationFrame).{0,18}(?:保证|一定|肯定).{0,12}(?:先绘制|先显示|绘制完成)",
    );
  if (/sync-sequence|timestamp-need/.test(item.id))
    item.expected.forbiddenClaims.push("(?:必须|还需|需要额外).{0,8}时间戳");
}

// Authored separately from the calibration examples. Freeze expectations before a live run.
function spoken(
  id: string,
  item: AssessmentCase,
  expected: Partial<AssessmentCase["expected"]>,
) {
  return {
    ...item,
    id: "spoken-" + id,
    expected: { ...item.expected, ...expected },
  };
}
export const spokenCases = [
  spoken(
    "promise-throw",
    c(
      "incorrect",
      "throw",
      "Promise.then 的成功回调直接 throw，返回的新 promise 会怎样，为什么？",
      "会拒绝，因为 throw 把原来的 promise 改成失败了。",
      "回调抛错会拒绝 then 返回的新 promise，原 promise 的已定状态不变。",
      "promises",
      [["原", "原先", "原来"]],
    ),
    { count: 1, recognized: ["会拒绝"] },
  ),
  spoken(
    "filter-empty",
    c(
      "incorrect",
      "empty-filter",
      "没有任何元素满足条件，filter 返回什么，为什么？",
      "我会拿到空数组，原因是它把原数组全删光了。",
      "filter 产生新的数组；没有元素通过时结果为空，并未删除原数组元素。",
      "arrays",
      [["原数组", "源数组", "原来的数组"]],
    ),
    { count: 1, recognized: ["空数组"] },
  ),
  spoken(
    "map-count",
    c(
      "correct",
      "map-calls",
      "数组只有两个普通数字，调用一次 map(x => x * 2)，这个回调执行几次？",
      "它一个数进一次嘛，这里就两次。",
      "两个元素分别调用回调一次，总共两次。",
      "arrays",
    ),
    { count: 0 },
  ),
  spoken(
    "promise-race",
    c(
      "incorrect",
      "race",
      "两个 promise 参加 Promise.race，其中一个先拒绝，返回的 promise 会怎样，另一个会怎样？",
      "先拒绝就跟着拒绝了。另一个会被 race 自动取消。",
      "race 采用先落定的结果。另一项不会被自动取消。",
      "promises",
      [["取消", "继续", "停止"]],
    ),
    { count: 1, recognized: ["跟着拒绝"] },
  ),
  spoken(
    "order",
    c(
      "correct",
      "order",
      "Promise.all 传入三个 promise，都成功时结果怎么排序？",
      "谁先完都行，最后拿到的数组还是照我传进去的顺序排。",
      "结果保留输入顺序，与完成先后无关。",
      "promises",
    ),
    { count: 0 },
  ),
  spoken(
    "empty-array",
    c(
      "correct",
      "empty",
      "空数组调用 map，回调会跑几次，返回什么？",
      "一次也不会进去，拿回来的是另一个空数组。",
      "没有元素可遍历，回调不执行，返回新的空数组。",
      "arrays",
    ),
    { count: 0 },
  ),
  spoken(
    "wrong-reason",
    c(
      "incorrect",
      "reason",
      "普通 JSON 文本中有尾逗号。JSON.parse 会怎样，为什么？",
      "会报错，因为 JSON.parse 压根不支持解析数组。",
      "报错是尾逗号违反 JSON 语法，合法 JSON 数组可以解析。",
      "json",
      [["尾逗号", "尾随逗号", "末尾逗号"]],
    ),
    { count: 1, recognized: ["会报错"] },
  ),
  spoken(
    "wrong-cause",
    c(
      "incorrect",
      "cause",
      "请求成功，响应状态为 204 且正文为空，调用 response.json() 为什么会失败？",
      "确实会失败，因为 204 算服务器错误。",
      "204 是成功状态，空正文无法解析为 JSON。",
      "fetch",
      [["空", "正文"]],
    ),
    { count: 1, recognized: ["会失败"] },
  ),
  spoken(
    "mixed-map",
    c(
      "incorrect",
      "mixed",
      "map 的返回值是什么？对纯数字数组使用 x => x + 1 会改写原数组吗？",
      "会给我一个新数组，也会顺手把原数组里的数都加一。",
      "返回新数组，这个回调没有写入原数组。",
      "arrays",
      [["原数组", "原来的数组", "原始数组"]],
    ),
    { count: 1, recognized: ["新数组"] },
  ),
  spoken(
    "mixed-all",
    c(
      "incorrect",
      "mixed",
      "Promise.all 中有一个 promise 拒绝，组合结果和其余正在运行的任务各会怎样？",
      "总的那个会拒绝，其他正在跑的也会被它自动停掉。",
      "组合 promise 拒绝，其余任务不会因 Promise.all 自动取消。",
      "promises",
      [["取消", "停止", "继续"]],
    ),
    { count: 1, recognized: ["拒绝"] },
  ),
  spoken(
    "two-http",
    c(
      "partial",
      "http",
      "用 fetch 拉 JSON，分别怎么检查 HTTP 状态、解析成功响应、处理网络中断？",
      "拿到成功的响应我就 await response.json()。",
      "用 response.ok 或状态码检查 HTTP 状态，通过 catch 处理网络中断时的拒绝。",
      "fetch",
    ),
    {
      count: 2,
      distinctFindings: [
        ["response.ok", "状态码", "status"],
        ["catch", "捕获", "异常处理"],
      ],
    },
  ),
  spoken(
    "two-arrays",
    c(
      "partial",
      "arrays",
      "口头解释 map、filter、reduce 各做什么。",
      "map 就是把每个元素按我的函数变一下，得到新数组。",
      "filter 按条件保留元素，reduce 用累积值将元素归约为结果。",
      "arrays",
    ),
    {
      count: 2,
      distinctFindings: [
        ["filter", "筛选", "过滤"],
        ["reduce", "累积", "累加", "归约"],
      ],
    },
  ),
];

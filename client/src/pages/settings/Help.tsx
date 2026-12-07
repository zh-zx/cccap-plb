import type { ReactNode } from 'react';
import { SectionCard } from '../../components/ui';

/* 帮助说明页：把全平台的操作常识集中在这里，让用户自助解决。
   观感与另外三个标签一致：eyebrow + 标题 + 发丝分隔 + 卡体（共享 SectionCard）。 */

function Section({ id, eyebrow, title, children }: { id: string; eyebrow: string; title: string; children: ReactNode }) {
  return <SectionCard id={id} eyebrow={eyebrow} title={title}><div style={{ lineHeight: 1.75 }}>{children}</div></SectionCard>;
}

/* 代码 / 配置块（与 AI 接入页同一观感） */
function Code({ children }: { children: ReactNode }) {
  return (
    <pre className="mono" style={{
      margin: 'var(--sp-2) 0 0', padding: 'var(--sp-3)', background: 'var(--surface-2)', border: '1px solid var(--border)',
      borderRadius: 'var(--radius-sm)', fontSize: 'var(--fs-xs)', lineHeight: 1.55,
      whiteSpace: 'pre-wrap', wordBreak: 'break-all', overflow: 'auto', color: 'var(--text)',
    }}>{children}</pre>
  );
}

/* 折叠块：长示例/细节收进 <details>，页面默认不被挤满 */
function Fold({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: 'var(--sp-3) var(--sp-4)', background: 'var(--surface-2)' }}>
      <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 'var(--fs-sm)' }}>{title}</summary>
      <div style={{ marginTop: 'var(--sp-3)' }}>{children}</div>
    </details>
  );
}

function SubTitle({ children }: { children: ReactNode }) {
  return <div className="label" style={{ margin: 'var(--sp-4) 0 var(--sp-2)' }}>{children}</div>;
}

const M = ({ children }: { children: ReactNode }) => <span className="mono" style={{ fontSize: 'var(--fs-xs)' }}>{children}</span>;

const TOC: [string, string][] = [
  ['h-start', '快速上手'], ['h-print', '打印总览'], ['h-ai', 'AI 接入'],
  ['h-io', '导入导出'], ['h-loc', '保存位置'], ['h-backup', '备份'], ['h-faq', '常见问题'],
];

const AGENT_JSON = `{
  // 服务端地址：这台电脑访问平台用的地址（局域网填服务器 IP，不要 localhost）
  "serverUrl": "http://192.168.1.10:7801",
  // 与服务端设置 print.agent_token 一致（服务端未设令牌可整行删掉）
  "token": "在此填入与服务端 print.agent_token 一致的令牌",
  // 代理在“打印中心”里显示的名字，建议用电脑名
  "agentName": "LAB-PC-01",
  // ZPL 网络打印机：键=打印中心里选的“打印机标识”，值=ip:port（斑马机一般 9100）
  "zplPrinters": {
    "zebra-1": "192.168.1.50:9100",
    "zebra-front": "192.168.1.51:9100"
  },
  // BarTender 渠道（可选，默认关闭；配好后才会在“打印方式”里可选）
  // templates 是任意数量的模板清单：每项 = {name, btw, printer}
  //   name=打印中心下拉里显示的模板名；btw=.btw 文件绝对路径；printer=该模板要用的打印机（可留空由 .btw 决定）
  // 每个 .btw 自行控制尺寸/形状/内容；系统把记录全部字段以 CSV 下发，模板各取所需列。
  "bartender": {
    "enabled": false,  // 配好后改 true
    "exe": "C:/Program Files (x86)/Seagull/BarTender Suite/BarTender.exe",
    "templates": [
      { "name": "FTA保存袋标·A4(13×5,3.8×2.1cm)", "btw": "C:/BarTender/fta-bag-a4.btw", "printer": "" },
      { "name": "FTA卡·培养皿标·4×2透明卷标(碳带)", "btw": "C:/BarTender/fta-card-4x2.btw", "printer": "热转印碳带打印机" },
      { "name": "冻存管标·3.6×0.95异形", "btw": "C:/BarTender/tube-36x95.btw", "printer": "" }
    ],
    // 命令行参数：一般不用填；若你的 BarTender 版本参数不同，再用它覆盖
    // 占位符：{template}=模板路径  {csv}=数据CSV路径  {printer}=打印机名
    // "args": ["/F={template}", "/D={csv}", "/P", "/NOLOGO", "/PRN={printer}"],
    // 喂给 BarTender 的 CSV 临时目录，留空 = 系统临时目录
    "dataDir": ""
  }
}
/* ⚠ JSON 本身不允许注释：上面 // 行仅作讲解，保存前请全部删掉。 */`;

export default function Help() {
  const goto = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  return (
    <div className="stack-lg" style={{ maxWidth: 900 }}>
      {/* 目录：长页导航，点一下平滑滚到对应区块 */}
      <div className="toolbar-row">
        <span className="label">本页目录</span>
        {TOC.map(([id, label]) => (
          <button key={id} className="btn btn-ghost btn-sm" onClick={() => goto(id)}>{label}</button>
        ))}
      </div>

      {/* ① 快速上手 */}
      <Section id="h-start" eyebrow="入门" title="快速上手">
        <div className="stack-md">
          <div>
            <SubTitle>登录与改密</SubTitle>
            在浏览器打开服务器地址（见 基本设置 → 服务器地址），用用户名 / 密码登录。首次部署自带管理员 <M>admin</M>（初始密码 <M>admin123</M>），请尽快改掉。
            改密目前由管理员在 用户管理 → 改密码 里重置；忘记密码就找另一位管理员。
          </div>

          <div>
            <SubTitle>四种角色</SubTitle>
            <table className="table table-scroll">
              <thead><tr><th style={{ width: 110 }}>角色</th><th>能做什么</th></tr></thead>
              <tbody>
                <tr><td><span className="pill">只读</span></td><td>查询 / 看 / 统计 / 地图；不能改任何数据</td></tr>
                <tr><td><span className="pill">操作员</span></td><td>极简工作台（适合手机 / 平板）：活化 / 转板 / 转冻存管 / 巡检 / 批量补录；FTA 卡与病菌库数据只读</td></tr>
                <tr><td><span className="pill">编辑者</span></td><td>再 + 录入、修改、登记、打印；不能批量迁移</td></tr>
                <tr><td><span className="pill">管理员</span></td><td>全部能力，含批量迁移 / 结果导入、用户管理与系统设置</td></tr>
              </tbody>
            </table>
          </div>

          <div>
            <SubTitle>FTA 卡流程（FTA 卡管理 页）</SubTitle>
            <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
              <li><b>发卡批次</b>：新建批次（编号段 / 日期 / 数量 / 领用人）并发出；回收时在同一行点「登记回收」。</li>
              <li><b>登记样品</b>：回收后用「样品」标签逐份录入（或扫码），一个孔位号 = 一份样品。</li>
              <li><b>五阶段补录</b>：在样品详情里补 DNA 提取 → DNA 保存位置 → PCR → 测序 → 基因型/结果；全部按<b>业务日期</b>填、可后补、不强制顺序。</li>
              <li><b>结果导入</b>：测序结果回来后用 Excel 批量回填，见下方「数据导入导出」。</li>
            </ol>
          </div>

          <div>
            <SubTitle>菌流程（晚疫病菌库 页）</SubTitle>
            <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
              <li><b>建菌株</b>：菌株台账 → 新菌株（菌株号 / 地区 / 分离年…）。</li>
              <li><b>建冻存管</b>：菌株详情里「登记传代」（活化 → 转回新管），顺手把新管介质与入盒位置填上。</li>
              <li><b>放入位置</b>：在「冻存管与位置」里建设备 → 冻存盒 → 把管放进孔位。</li>
              <li><b>到期提醒</b>：「到期/传代」列出逾期或 30 天内到期的菌株（到期 = 最近活化 + 介质周期，水 = 12 个月）；到期就再登记一次传代。</li>
              <li><b>打印标签</b>：菌株详情「打印标签」，或到 标签打印 → 打印中心 批量选。</li>
            </ol>
          </div>

          <div>
            <SubTitle>扫码录入</SubTitle>
            列表页右上「扫码」支持三种输入：摄像头、扫码枪（键盘模拟，即插即用）、手动输入。扫到的编号会自动作为搜索条件定位到目标记录。
          </div>
        </div>
      </Section>

      {/* ② 打印总览 */}
      <Section id="h-print" eyebrow="标签打印" title="打印总览（代理 / 三种打印方式）">
        <div className="stack-md">
          <div>
            <SubTitle>先搞清两个名词</SubTitle>
            <ul style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
              <li><b>打印代理</b>：装在「接打印机那台电脑」上的小工具（托盘常驻）。网页本身不能直接驱动打印机，标签任务都靠它转发、真正出纸。</li>
              <li><b>打印方式（渠道）</b>：代理出纸的三种手段——
                <b>系统驱动/HTML</b>（通用：用电脑上装的打印机驱动打印渲染好的标签，任何带驱动的打印机都行）；
                <b>BarTender</b>（调用那台电脑装的 BarTender，按 .btw 模板打，数据以 CSV 传入）；
                <b>ZPL 斑马</b>（把指令直接发给网络标签机，需配 IP:端口）。</li>
            </ul>
            <div className="muted" style={{ marginTop: 6, fontSize: 'var(--fs-sm)' }}>
              哪种方式能选，取决于当时所选代理电脑上配了什么；灰色不可选 = 该代理没配这种渠道，原因就写在卡片上。
            </div>
          </div>

          <div>
            <SubTitle>启动代理 · 常驻 · 开机自启</SubTitle>
            <ul style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
              <li>双击 <M>print-agent\start-agent.bat</M> 启动（静默跑，托盘图标常驻）。</li>
              <li>关掉状态窗口只是<b>最小化到托盘</b>，代理还在干活；要真正退出，右键托盘图标 →「退出」。</li>
              <li><b>开机自启</b>：右键该 .bat 创建快捷方式，<M>Win + R</M> 输入 <M>shell:startup</M> 回车，把快捷方式放进启动文件夹。</li>
              <li>代理断线会自动重连；重新上线时，之前排队的任务会<b>自动补发</b>，无需手动重发。</li>
            </ul>
          </div>

          <Fold title="配置文件 agent.json（完整示例 · 带注释讲解）">
            <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginBottom: 6 }}>
              位置：<M>print-agent\agent.json</M>（可从 <M>agent.example.json</M> 复制；缺失则全用默认值）。
              优先级：<b>环境变量（PLB_SERVER_URL / PLB_AGENT_TOKEN / PLB_AGENT_NAME）&gt; agent.json &gt; 默认</b>。
            </div>
            <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginBottom: 6, padding: 'var(--sp-2)', background: 'var(--accent-soft)', borderRadius: 'var(--radius-sm)' }}>
              <b>v1.30.0 起推荐用网页配置：</b>「标签打印 → 打印设备 → 代理配置」页可以直接可视化修改每台代理的
              BarTender（启用开关、exe 路径、模板表格）和 ZPL/TSPL 网络直发地址，<b>保存后立即生效，不用重启代理</b>，
              还能在线检测路径是否真实存在、查看历史版本并一键回滚。agent.json 仍照常可用，只保留连接参数
              （serverUrl / token / agentName）与两个安全开关（allowRemoteConfig / allowedExeDirs）。
            </div>
            <Code>{AGENT_JSON}</Code>
          </Fold>

          <div>
            <SubTitle>配 BarTender（按 .btw 模板打印）</SubTitle>
            <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
              <li>在接打印机那台电脑上装好 BarTender。</li>
              <li>用 BarTender 做<b>任意多个</b>标签模板，各存为 .btw。<b>尺寸、形状、内容、条码全由每个 .btw 自己决定</b>（如 A4 整版 13×5 每枚 3.8×2.1cm、4×2cm 透明卷标、3.6×0.95cm 异形冻存管……都可以）。系统在打印时把<b>记录的全部字段</b>以 UTF-8 CSV 下发，每个 .btw 只映射它需要的那几列（列名＝字段名，如 <M>isolate_no</M>、<M>country</M>、<M>host</M>、<M>variety</M>、<M>medium</M>、<M>generation</M>、<M>location</M>、<M>sample_no</M>、<M>result_status</M> 等，中文不乱码）。</li>
              <li>登记模板（二选一）：<b>推荐</b>到网页「打印设备 → 代理配置」页把「是否启用」改成启用、填 exe 路径，在模板表格里逐行加上模板名和 .btw 路径，点「保存并下发」<b>立即生效、无需重启</b>；或者按老办法编辑 <M>agent.json</M>：<M>bartender.enabled</M> 改 <M>true</M>，<M>exe</M> 指向 BarTender 的 exe，<M>templates</M> 写成数组，每项 <M>{'{ name, btw, printer }'}</M>：<M>name</M> 是打印中心下拉里显示的模板名、<M>btw</M> 是 .btw 绝对路径、<M>printer</M> 是该模板要用的打印机（留空则由 .btw 自带设置决定），改完重启代理。</li>
              <li>到 标签打印 → 打印中心，「打印方式」选 <b>BarTender</b>（之前是灰的，现在可点），再从「BarTender 模板」下拉里<b>选一个</b>要用的 .btw——列表就是你在这台代理上配的模板名。</li>
            </ol>
            <Fold title="BarTender 版本不同、命令行参数对不上怎么办？">
              <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
                默认参数为尽力而为：<M>/F=模板 /D=CSV /P /NOLOGO</M>（Starter 版不支持命令行）。可在 <M>agent.json</M> 用 <M>bartender.args</M> 覆盖为由你自己定的参数数组，
                占位符 <M>{'{template}'}</M>（模板路径）、<M>{'{csv}'}</M>（数据 CSV 路径）、<M>{'{printer}'}</M>（打印机名）会被自动替换。
              </div>
            </Fold>
          </div>

          <div>
            <SubTitle>配 ZPL（网络斑马机直发指令）</SubTitle>
            <div style={{ marginBottom: 6 }}>
              有网络斑马机（RAW 9100）时，<b>推荐</b>到网页「打印设备 → 代理配置」页的「网络直发地址」里点「+ 添加地址」，填打印机名和 <M>IP:端口</M>，保存即生效；
              也可以按老办法写在 <M>agent.json.zplPrinters</M> 里把「打印机标识」映射到 <M>"ip:port"</M>：
            </div>
            <Code>{`"zplPrinters": {
  "zebra-1": "192.168.1.50:9100"
}`}</Code>
            <ul style={{ margin: 'var(--sp-2) 0 0', paddingLeft: 20, display: 'grid', gap: 4 }}>
              <li>配置生效后，打印中心的「打印方式」里 <b>ZPL</b> 才会变为可点；没有网络 ZPL 打印机则该渠道保持灰色。</li>
              <li>安全闸门不变：还必须在「打印设备 → 打印机校准」页为该机确认 ZPL 协议并打出校准测试签，服务端才允许直发。</li>
            </ul>
          </div>

          <div>
            <SubTitle>打印队列与状态</SubTitle>
            <table className="table table-scroll">
              <thead><tr><th style={{ width: 100 }}>状态</th><th>含义</th><th style={{ width: 150 }}>能否取消</th></tr></thead>
              <tbody>
                <tr><td><span className="pill">待派发</span></td><td>代理不在线，任务先排队；代理上线自动补发</td><td>可取消</td></tr>
                <tr><td><span className="pill">已排队</span></td><td>已发给代理，等待出纸</td><td>可取消（已开始出纸的无法回撤）</td></tr>
                <tr><td><span className="pill ok">完成</span></td><td>代理回报打印完成</td><td>—</td></tr>
                <tr><td><span className="pill danger">错误</span></td><td>打印失败，鼠标悬停看原因</td><td>可取消（清理掉）</td></tr>
                <tr><td><span className="pill">已取消</span></td><td>已撤回，不再出纸</td><td>—</td></tr>
              </tbody>
            </table>
            <div className="muted" style={{ marginTop: 6, fontSize: 'var(--fs-sm)' }}>
              队列支持逐行取消；一旦标签已在出纸，就叫不回来了——提交前先看预览。
            </div>
          </div>
        </div>
      </Section>

      {/* ③ AI 接入 */}
      <Section id="h-ai" eyebrow="设置 · AI 接入" title="给 AI 开一把「钥匙」">
        <div className="stack-md">
          <div>
            管理员在 系统设置 → AI 接入 →「发一把钥匙」：填给谁、选权限档（三档角色）、可选有效期。钥匙明文<b>只显示这一次</b>，请立刻保存；
            后续可随时<b>禁用</b>（临时）或<b>吊销</b>（永久）。每次调用都会进审计，页下方「AI 干了什么」可查。
          </div>

          <div>
            <SubTitle>三种接入方式（按方式选，不按 AI 品牌）</SubTitle>
            <ul style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
              <li><b>MCP · 网络/HTTP</b>：服务端已就绪 <M>POST /mcp</M>，配置 <M>url</M> + <M>Authorization: Bearer plb_…</M> 即可；AI 里有「MCP / 连接器」设置就用它。</li>
              <li><b>MCP · 本机命令/stdio</b>：<M>npx -y cccap-plb-mcp</M>，配 <M>PLB_URL</M> 与 <M>PLB_TOKEN</M> 环境变量；适合能跑本机命令的客户端。</li>
              <li><b>REST / CLI</b>：REST 直接调 <M>/api/ai/*</M> 带 Bearer；CLI 装好后用 <M>plb</M> 命令（如 <M>plb stats</M>、<M>plb search-samples --country CN</M>）。</li>
            </ul>
          </div>

          <div>
            <SubTitle>作用域＝钥匙的权限档</SubTitle>
            <ul style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
              <li><b>只读</b>：只读（检索、统计、地图、到期提醒）。</li>
              <li><b>编辑者</b>：再 + 录入样品、提交打印。</li>
              <li><b>管理员</b>：再 + 批量迁移 / 结果导入——<b>迁移与批量导入仅管理员</b>可用。</li>
              <li>写操作（录入 / 打印 / 迁移）AI 会先向你<b>完整复述将要提交的内容并征得确认</b>，确认前不会提交。</li>
            </ul>
            <div className="muted" style={{ marginTop: 6, fontSize: 'var(--fs-sm)' }}>
              排查连不上：本页「测试连接」粘贴钥匙自测；局域网地址要用服务器 IP（别用 localhost）。
            </div>
          </div>
        </div>
      </Section>

      {/* ④ 数据导入导出 */}
      <Section id="h-io" eyebrow="数据" title="数据导入导出">
        <div className="stack-md">
          <div>
            <SubTitle>Excel 结果导入向导（FTA 卡管理 → 结果导入）</SubTitle>
            <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
              <li><b>选文件</b>：上传 .xlsx / .xls，页面会显示行数列数。</li>
              <li><b>列映射</b>：指定「样品编号列」（必填），再指定基因型列（多值用逗号 / 分号）、测序日期列（可空）。</li>
              <li><b>提交</b>：看导入结果——更新 / 跳过（没有此样品）/ 错误数，错误可展开逐行排查。</li>
            </ol>
          </div>
          <div>
            <SubTitle>导入规则（放心批量）</SubTitle>
            <ul style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
              <li>按<b>样品编号</b>匹配合并：基因型去重追加，可跨年多次导入、多次补录。</li>
              <li>伪值自动归位：「Failed」「存疑」（含 chk=对照）这类写在基因型里的历史伪值，会被归到<b>结果状态</b>；Failed 优先于存疑。</li>
              <li>样本未被本次文件覆盖的列不会被清空。</li>
            </ul>
          </div>
          <div>
            <SubTitle>导出</SubTitle>
            已支持：样品/菌株列表可按当前筛选「导出」为 Excel —— 在 FTA 卡管理 → 样品、晚疫病菌库 → 菌株台账 两个列表的工具栏点「导出」，即下载<b>全部匹配结果</b>（不受分页限制）。程序化批量取数仍可用 AI 接入的检索工具（<M>search_samples</M> / <M>search_isolates</M> 等）。
          </div>
        </div>
      </Section>

      {/* ⑤ 保存位置可视化 */}
      <Section id="h-loc" eyebrow="晚疫病菌库" title="保存位置可视化（设备 → 盒 → 孔位）">
        <div className="stack-md">
          <ul style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
            <li>层级：<b>设备</b>（液氮罐 / 冰箱）→ <b>冻存盒</b> → <b>孔位</b>。新建盒时填「行数 × 列数」（如 8 × 12），系统自动生成孔位矩阵并按 A1、B2… 编号。</li>
            <li>盒内孔位是<b>热区图</b>，颜色即状态：<span className="pill ok">在存</span>绿、<span className="pill warn">临期(30天)</span>黄、<span className="pill danger">逾期</span>红、<span className="pill">空孔</span>灰；悬停 / 点开看该孔菌株与到期情况。</li>
            <li>菌株登记传代时，把「转回新管」放进某个孔位即可；DNA 样品也有一位保存位置（样品详情里）。</li>
          </ul>
        </div>
      </Section>

      {/* ⑥ 备份 */}
      <Section id="h-backup" eyebrow="系统设置 · 基本设置" title="数据库备份">
        <div className="stack-md">
          <ul style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 4 }}>
            <li><b>立即备份</b>：基本设置页一键生成数据库快照，列表按时间倒序展示。</li>
            <li><b>自动备份</b>：服务端<b>每天自动备份一次</b>——今天还没备份过就自动生成快照（开机启动时若今天没备过会立即补上），保留 30 天（由设置项 <M>backup.enabled</M> / <M>backup.retention_days</M> 控制）。</li>
            <li>备份保存在服务器 <M>server/data/backups/</M>；建议定期把该目录拷到别的电脑 / U 盘，别把鸡蛋放在一个篮子里。</li>
          </ul>
        </div>
      </Section>

      {/* ⑦ 常见问题 */}
      <Section id="h-faq" eyebrow="帮助" title="常见问题">
        <div className="stack-sm">
          <Fold title="打印没反应 / 打印中心说没有在线代理？">
            代理没在线。到「接打印机那台电脑」双击 <M>print-agent\start-agent.bat</M>；代理会常驻托盘，任务会自动补发。
          </Fold>
          <Fold title="某种打印方式灰着点不了？">
            该在线代理没启用 / 没配置这个渠道：BarTender 需启用且 exe 存在（电脑装好 BarTender）；ZPL 需配好网络打印机地址。
            到「打印设备 → 代理配置」页可以直接改（保存即生效、无需重启，改完还能在线检测路径对不对）；
            也可以按老办法改 agent.json（<M>bartender.enabled</M>、<M>zplPrinters</M>），改完要重启代理。
          </Fold>
          <Fold title="中文打印机名显示乱码？">
            Windows 下已知问题（打印机名编码），不影响打印能力；如只是显示问题可忽略，或改用「默认打印机」打印。
          </Fold>
          <Fold title="忘记密码？">
            找另一位管理员：系统设置 → 用户管理 → 改密码 重置。
          </Fold>
          <Fold title="任务一直「待派发」？">
            代理不在线而已——上线后会自动补发，不用取消重发。
          </Fold>
          <Fold title="AI 说连不上平台？">
            到 系统设置 → AI 接入 →「测试连接」自测钥匙；局域网用服务器 IP，不要用 localhost。
          </Fold>
        </div>
      </Section>
    </div>
  );
}

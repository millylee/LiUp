use clap::{Args, Parser, Subcommand};
use std::{ffi::OsString, path::PathBuf};

#[derive(Parser)]
#[command(
    name = "liup",
    version,
    about = "LiUp（鲤跃） (liup) — 检测和更新本机软件",
    after_help = "示例\n  liup open desktop\n  liup web\n  liup scan --provider scoop\n  liup update jj\n  liup self-update  (Windows 安装版根目录入口)"
)]
pub struct Cli {
    /// 指定插件目录，默认读取 LIUP_PLUGIN_DIR 或可执行文件旁的 plugins/
    #[arg(long, global = true, value_name = "DIR")]
    pub plugin_dir: Option<PathBuf>,

    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Subcommand)]
pub enum Command {
    /// 启动 LiUp（鲤跃） 本地 Web 面板
    Web {
        /// 监听端口，默认为 8765，指定 0 可分配临时端口
        #[arg(short, long, value_name = "PORT")]
        port: Option<u16>,
        /// 仅打印访问地址，手动打开浏览器
        #[arg(long)]
        no_open: bool,
    },
    /// 检测已安装软件和可用更新
    Scan {
        /// 只扫描指定渠道
        #[arg(long, value_name = "ID")]
        provider: Option<String>,
        /// 输出完整 JSON 报告（管道默认格式）
        #[arg(long, conflicts_with = "stream")]
        json: bool,
        /// 按行输出扫描事件（NDJSON）
        #[arg(long)]
        stream: bool,
    },
    /// 更新指定的软件并复查安装版本
    Update(UpdateArgs),
    /// 预览批次，或通过标准输入确认原计划
    Batch {
        /// 渠道:安装ID，可指定多项
        #[arg(conflicts_with_all=["retry","stdin"])]
        targets: Vec<String>,
        /// 仅预览指定历史批次的失败项
        #[arg(long, conflicts_with = "stdin")]
        retry: Option<u64>,
        #[arg(long, requires = "confirm")]
        stdin: bool,
        /// 执行标准输入中的完整 JSON 计划
        #[arg(long, requires = "stdin")]
        confirm: bool,
    },
    /// 查询单项与批次历史（JSON，时间为 Unix 毫秒）
    History {
        #[arg(long)]
        id: Option<u64>,
        #[arg(long)]
        json: bool,
    },
    /// 按当前安装实例忽略一个候选版本，--remove 取消
    Ignore {
        #[arg(long, required_unless_present = "stdin", conflicts_with = "stdin")]
        provider: Option<String>,
        #[arg(
            long,
            required_unless_present = "stdin",
            conflicts_with = "stdin",
            allow_hyphen_values = true
        )]
        id: Option<String>,
        #[arg(long, required_unless_present = "stdin", conflicts_with = "stdin")]
        version: Option<String>,
        #[arg(long)]
        remove: bool,
        #[arg(long)]
        stdin: bool,
    },
    /// 管理渠道和前端插件
    Plugin {
        #[command(subcommand)]
        command: PluginCommand,
    },
    /// 启动前端插件，使用 -- 向插件传递参数
    Open {
        #[arg(value_name = "FRONTEND")]
        frontend: String,
        #[arg(last = true, value_name = "ARG")]
        args: Vec<OsString>,
    },
}

#[derive(Subcommand)]
pub enum PluginCommand {
    /// 列出已发现的插件
    List(OutputArgs),
}

#[derive(Args)]
pub struct OutputArgs {
    /// 输出 JSON（管道默认格式）
    #[arg(long)]
    pub json: bool,
}

#[derive(Args)]
#[command(
    after_help = "示例\n  liup update jj --provider scoop\n  liup update --provider example --id global/demo"
)]
pub struct UpdateArgs {
    /// 完整软件名
    #[arg(value_name = "NAME", conflicts_with = "stdin")]
    pub name: Option<String>,
    /// 限定安装渠道
    #[arg(long, value_name = "ID", conflicts_with = "stdin")]
    pub provider: Option<String>,
    /// 精确选择安装实例，须同时指定 --provider
    #[arg(
        long,
        value_name = "INSTALLATION_ID",
        allow_hyphen_values = true,
        requires = "provider",
        conflicts_with = "stdin"
    )]
    pub id: Option<String>,
    /// 读取标准输入中的单项更新 JSON 请求，并返回 JSON 结果
    #[arg(long)]
    pub stdin: bool,
    /// 输出 JSON 更新结果（管道默认格式）
    #[arg(long)]
    pub json: bool,
}

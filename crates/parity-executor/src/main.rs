//! `parity-executor`: the managed-execution executor.
//!
//! ```text
//! parity-executor serve          poll the control plane and run jobs (the service)
//! parity-executor self-check     verify this build and its configuration, then exit
//! parity-executor keygen <kind> <directory>
//!                                write a new key pair: `dispatch` (for the control plane) or
//!                                `executor` (sealing and signing keys for this executor)
//! parity-executor run-job        internal: one run, started by `serve`
//! parity-executor run-probe      internal: one verification probe, started by `serve`
//! ```

use parity_executor::settings::Settings;
use std::path::Path;
use std::process::ExitCode;

/// Variables that hold key material. Removed from this process's environment once read.
const SECRET_VARIABLES: &[&str] = &["PARITY_EXECUTOR_SEALING_KEY", "PARITY_EXECUTOR_SIGNING_KEY"];

fn runtime() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("cannot start the runtime: {e}"))
}

fn load_settings() -> Result<Settings, String> {
    let settings = Settings::from_env(&|name| std::env::var(name).ok())?;
    // Before any thread exists. Run processes get an empty environment regardless.
    for name in SECRET_VARIABLES {
        std::env::remove_var(name);
    }
    Ok(settings)
}

fn serve() -> Result<(), String> {
    let settings = load_settings()?;
    runtime()?.block_on(async {
        let shutdown = tokio_util::sync::CancellationToken::new();
        {
            let shutdown = shutdown.clone();
            tokio::spawn(async move {
                #[cfg(unix)]
                {
                    use tokio::signal::unix::{signal, SignalKind};
                    let mut terminate = signal(SignalKind::terminate()).ok();
                    tokio::select! {
                        _ = tokio::signal::ctrl_c() => {}
                        _ = async { match terminate.as_mut() { Some(s) => { s.recv().await; } None => std::future::pending().await } } => {}
                    }
                }
                #[cfg(not(unix))]
                {
                    let _ = tokio::signal::ctrl_c().await;
                }
                shutdown.cancel();
            });
        }
        parity_executor::control::serve(settings, shutdown).await
    })
}

fn self_check() -> Result<(), String> {
    println!("version: {}", env!("CARGO_PKG_VERSION"));
    println!("test-hooks: {}", if parity_executor::TEST_HOOKS { "COMPILED IN" } else { "off" });
    if parity_executor::TEST_HOOKS {
        return Err("this build contains the loopback test hooks and must not run as a service".to_string());
    }
    let settings = load_settings()?;
    println!("executor: {}", settings.executor_id);
    println!("control plane: {}", settings.control_url);
    println!("dispatch keys trusted: {}", settings.control_keys.len());
    println!(
        "refused address blocks (besides the built-in list): {}",
        settings.supervisor.denied_cidrs.len()
    );
    if settings.supervisor.denied_cidrs.is_empty() {
        return Err("PARITY_EXECUTOR_DENY_CIDRS is empty; list this executor's own addresses and its network's ranges".to_string());
    }
    println!("ok");
    Ok(())
}

fn write_new(path: &Path, content: &str, private: bool) -> Result<(), String> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if private { 0o600 } else { 0o644 });
    }
    #[cfg(not(unix))]
    let _ = private;
    let mut file = options.open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    writeln!(file, "{content}").map_err(|e| format!("{}: {e}", path.display()))
}

fn keygen(kind: &str, directory: &str) -> Result<(), String> {
    let directory = Path::new(directory);
    if !directory.is_dir() {
        return Err(format!("{} is not a directory", directory.display()));
    }
    match kind {
        "dispatch" => {
            let (private, public) = parity_executor::keys::generate_signing_pair()?;
            write_new(&directory.join("dispatch.key"), &private, true)?;
            write_new(&directory.join("dispatch.pub"), &public, false)?;
            println!("dispatch.key  private; belongs to the control plane only");
            println!("dispatch.pub  public; give to the executor as PARITY_EXECUTOR_CONTROL_PUBLIC_KEYS");
        }
        "executor" => {
            let (sealing_private, sealing_public) = parity_executor::keys::generate_sealing_pair()?;
            let (signing_private, signing_public) = parity_executor::keys::generate_signing_pair()?;
            write_new(&directory.join("sealing.key"), &sealing_private, true)?;
            write_new(&directory.join("sealing.pub"), &sealing_public, false)?;
            write_new(&directory.join("signing.key"), &signing_private, true)?;
            write_new(&directory.join("signing.pub"), &signing_public, false)?;
            println!("sealing.key, signing.key  private; stay on the executor");
            println!("sealing.pub, signing.pub  public; give to the control plane");
        }
        other => return Err(format!("unknown key kind `{other}`; use `dispatch` or `executor`")),
    }
    Ok(())
}

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let outcome = match arguments.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["run-job"] => match runtime() {
            Ok(runtime) => {
                let code = runtime.block_on(parity_executor::child::main());
                // Do not wait for the thread blocked reading standard input.
                std::process::exit(code);
            }
            Err(e) => Err(e),
        },
        ["run-probe"] => match runtime() {
            Ok(runtime) => {
                let code = runtime.block_on(parity_executor::probe::main());
                std::process::exit(code);
            }
            Err(e) => Err(e),
        },
        ["serve"] => serve(),
        ["self-check"] => self_check(),
        ["keygen", kind, directory] => keygen(kind, directory),
        _ => Err("usage: parity-executor <serve | self-check | keygen <dispatch|executor> <directory>>".to_string()),
    };
    match outcome {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("parity-executor: {message}");
            ExitCode::FAILURE
        }
    }
}

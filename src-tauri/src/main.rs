// Sur Windows, sans cet attribut, le binaire tourne en mode console et Windows
// ouvre automatiquement une fenêtre console (visible dans la barre des tâches
// à côté de l'app). En release, on force le sous-système "windows" pour éviter
// ça. En debug on garde la console pour les logs.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Before any Tauri setup: Prime starts every RLM kernel through this subcommand.
    let args: Vec<String> = std::env::args_os().skip(1).map(|arg| arg.to_string_lossy().into_owned()).collect();
    if args.first().map(String::as_str) == Some(claakecode_app::sandbox_exec::SUBCOMMAND) {
        claakecode_app::sandbox_exec::run(&args[1..]);
    }
    claakecode_desktop_lib::run()
}

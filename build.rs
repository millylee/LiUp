fn main() {
    #[cfg(windows)]
    {
        if cfg!(feature = "desktop") {
            // Share the Web palette without a runtime file dependency.
            let source = "plugins/web/palette.css";
            println!("cargo:rerun-if-changed={source}");
            let mut colors = String::new();
            for line in std::fs::read_to_string(source).unwrap().lines() {
                if let Some(property) = line.trim().strip_prefix("--") {
                    let (name, hex) = property.trim_end_matches(';').split_once(": #").unwrap();
                    let value = u32::from_str_radix(hex, 16).unwrap();
                    colors.push_str(&format!(
                        "const {}: u32 = {value};\n",
                        name.to_ascii_uppercase()
                    ));
                }
            }
            let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
            std::fs::write(out.join("palette.rs"), colors).unwrap();
        }
        println!("cargo:rerun-if-changed=assets/LiUp.ico");
        tauri_winres::WindowsResource::new()
            .set_icon_with_id("assets/LiUp.ico", "1")
            .set("ProductName", "LiUp")
            .set("FileDescription", "LiUp 鲤跃")
            .compile()
            .expect("compile LiUp Windows resources");
    }
}

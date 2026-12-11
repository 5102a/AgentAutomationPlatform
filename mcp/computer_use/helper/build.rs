fn main() {
    #[cfg(target_os = "macos")]
    {
        use std::env;
        use std::path::PathBuf;
        use std::process::Command;

        println!("cargo:rerun-if-changed=src/backend/ocr_macos.m");
        let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR not set"));
        let obj_path = out_dir.join("ocr_macos.o");
        let lib_path = out_dir.join("libaap_ocr_macos.a");

        let status = Command::new("/usr/bin/clang")
            .args([
                "-c",
                "-O2",
                "-fobjc-arc",
                "-Wall",
                "src/backend/ocr_macos.m",
                "-o",
            ])
            .arg(&obj_path)
            .status()
            .expect("Failed to invoke clang for ocr_macos.m");
        assert!(status.success(), "clang failed to compile ocr_macos.m");

        let ar_status = Command::new("/usr/bin/ar")
            .args(["rcs"])
            .arg(&lib_path)
            .arg(&obj_path)
            .status()
            .expect("Failed to invoke ar");
        assert!(ar_status.success(), "ar failed to archive libaap_ocr_macos.a");

        println!("cargo:rustc-link-search=native={}", out_dir.display());
        println!("cargo:rustc-link-lib=static=aap_ocr_macos");
        println!("cargo:rustc-link-lib=framework=Vision");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=ImageIO");
    }
}

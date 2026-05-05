use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());

    let slice_file = manifest_dir.join("slices/MumbleServer_v1_5_735.ice");
    let stem = slice_file
        .file_stem()
        .unwrap()
        .to_string_lossy()
        .into_owned();

    let gen_dir = out_dir.join("generated");
    std::fs::create_dir_all(&gen_dir).unwrap();

    println!("cargo:rerun-if-changed={}", slice_file.display());
    println!("cargo:rerun-if-changed=ffi/shim.h");
    println!("cargo:rerun-if-changed=ffi/shim.cpp");
    println!("cargo:rerun-if-changed=build.rs");

    // 1) slice2cpp -> generated/MumbleServer_v1_5_735.{h,cpp}
    // The Ice standard slice include dir varies between distros (Manjaro:
    // /usr/share/ice/slice, Debian: /usr/share/Ice-3.7.x/slice). Override
    // with ICE_SLICE_DIR if needed.
    let ice_slice_dir = env::var("ICE_SLICE_DIR")
        .unwrap_or_else(|_| "/usr/share/ice/slice".to_string());
    let status = Command::new("slice2cpp")
        .arg(format!("-I{ice_slice_dir}"))
        .arg("--output-dir")
        .arg(&gen_dir)
        .arg(&slice_file)
        .status()
        .expect("failed to invoke slice2cpp; install zeroc-ice C++ tools");
    if !status.success() {
        panic!("slice2cpp exited with {}", status);
    }

    let gen_cpp = gen_dir.join(format!("{stem}.cpp"));

    // 2) Compile generated C++ + shim into a static lib.
    cc::Build::new()
        .cpp(true)
        .std("c++17")
        .file(&gen_cpp)
        .file("ffi/shim.cpp")
        .include(&gen_dir)
        .include("ffi")
        .include("/usr/include")
        // Ice C++11 mapping requires this define so headers expose the
        // shared_ptr-based API (matches libIce++11.so).
        .define("ICE_CPP11_MAPPING", None)
        .flag_if_supported("-Wno-unused-parameter")
        .compile("mcp_shim");

    // 3) Link the C++11 Ice runtime.
    println!("cargo:rustc-link-lib=dylib=Ice++11");
    println!("cargo:rustc-link-lib=dylib=stdc++");

    // 4) bindgen on the C ABI header so Rust gets the Mcp* declarations.
    let bindings = bindgen::Builder::default()
        .header("ffi/shim.h")
        .clang_arg("-I/usr/include")
        .allowlist_type("Mcp.*")
        .allowlist_function("mcp_.*")
        .allowlist_var("MCP_.*")
        .prepend_enum_name(false)
        .parse_callbacks(Box::new(bindgen::CargoCallbacks::new()))
        .generate()
        .expect("bindgen failed");
    bindings
        .write_to_file(out_dir.join("bindings.rs"))
        .expect("failed to write bindings.rs");
}

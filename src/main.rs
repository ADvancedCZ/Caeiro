mod classifier;
mod collector;
mod engine;
mod memory;
mod replay;
mod reply;
mod router;
mod worker;

#[cfg(test)]
mod tests;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "--engine") {
        return Ok(engine::serve(&args)?);
    }
    let data = replay::run()?;
    if args.is_empty() {
        println!("{data:#}");
    } else if args == ["--dashboard"] {
        // Resolve at runtime so a distributed executable never embeds the build directory.
        let dir = std::env::current_dir()?.join("dashboard");
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join("demo.js"), replay::script(&data))?;
        println!("Generated dashboard/demo.js from synthetic messages.");
    } else {
        return Err("Usage: caeiro [--dashboard]".into());
    }
    Ok(())
}

//! Resource policy shared with src/wasm-policy.ts. Check declared sizes before
//! constructing an instance. Wasmi then validates all bodies, types and indices.
use anyhow::{Result, bail, ensure};
use wasmparser::{
    BlockType, ElementItems, ElementKind, Encoding, Operator, Parser, Payload, RefType, TableInit,
};

pub fn check(wasm: &[u8], memory_mib: u16) -> Result<()> {
    super::check_memory_mib(memory_mib)?;
    let max_pages = u64::from(memory_mib) * 16; // WebAssembly pages are 64 KiB.
    ensure!(wasm.len() <= crate::package::MAX_MODULE, "Module too large");
    let mut sections = 0;
    for entry in Parser::new(0).parse_all(wasm) {
        let entry = entry?;
        if entry.as_section().is_some() {
            sections += 1;
            ensure!(sections <= 256, "Too many sections");
        }
        match entry {
            Payload::Version {
                encoding: Encoding::Module,
                ..
            }
            | Payload::End(_)
            | Payload::CustomSection(_) => {}
            Payload::ImportSection(r) => ensure!(r.count() == 0, "Game imports forbidden"),
            Payload::StartSection { .. } => bail!("Game start function forbidden"),
            Payload::TypeSection(r) => {
                ensure!(r.count() <= 32768, "Too many types");
                for sig in r.into_iter_err_on_gc_types() {
                    let sig = sig?;
                    ensure!(
                        sig.params().len() <= 128
                            && sig.results().len() <= 1
                            && sig
                                .params()
                                .iter()
                                .chain(sig.results())
                                .all(|ty| !ty.is_reference_type()),
                        "Invalid function signature"
                    );
                }
            }
            Payload::FunctionSection(r) => ensure!(r.count() <= 131072, "Too many functions"),
            Payload::MemorySection(r) => {
                ensure!(r.count() == 1, "Expected one memory");
                for m in r {
                    let m = m?;
                    ensure!(
                        !m.shared
                            && !m.memory64
                            && m.page_size_log2.is_none()
                            && m.maximum
                                .is_some_and(|max| m.initial <= max && max <= max_pages),
                        "Expected bounded 32-bit memory up to {memory_mib} MiB"
                    );
                }
            }
            Payload::TableSection(r) => {
                ensure!(r.count() <= 1, "Too many tables");
                for table in r {
                    let table = table?;
                    let t = table.ty;
                    ensure!(
                        !t.shared
                            && !t.table64
                            && t.element_type == RefType::FUNCREF
                            && matches!(table.init, TableInit::RefNull)
                            && t.maximum
                                .is_some_and(|max| t.initial <= max && max <= 65536),
                        "Expected bounded funcref table"
                    );
                }
            }
            Payload::ExportSection(r) => {
                ensure!(r.count() <= 512, "Too many exports");
                for export in r {
                    ensure!(export?.name.len() <= 128, "Export name too long");
                }
            }
            Payload::GlobalSection(r) => {
                ensure!(r.count() <= 16384, "Too many globals");
                for global in r {
                    ensure!(
                        !global?.ty.content_type.is_reference_type(),
                        "Expected numeric global"
                    );
                }
            }
            Payload::ElementSection(r) => {
                ensure!(r.count() <= 1024, "Too many element segments");
                for elem in r {
                    let elem = elem?;
                    ensure!(
                        matches!(
                            elem.kind,
                            ElementKind::Active {
                                table_index: None,
                                ..
                            }
                        ) && matches!(elem.items, ElementItems::Functions(f) if f.count() <= 65536),
                        "Invalid table initializer"
                    );
                }
            }
            Payload::DataSection(r) => ensure!(r.count() <= 32768, "Too many data segments"),
            Payload::DataCountSection { count, .. } => {
                ensure!(count <= 32768, "Too many data segments")
            }
            Payload::CodeSectionStart { count, .. } => ensure!(count <= 131072, "Too many bodies"),
            Payload::CodeSectionEntry(body) => {
                let range = body.range();
                ensure!(
                    range.end.saturating_sub(range.start) <= 4 * 1024 * 1024,
                    "Function too large"
                );
                let locals = body.get_locals_reader()?;
                ensure!(locals.get_count() <= 8192, "Too many local groups");
                let mut total = 0_u64;
                for local in locals {
                    let (count, ty) = local?;
                    ensure!(!ty.is_reference_type(), "Expected numeric local");
                    total += u64::from(count);
                    ensure!(total <= 16384, "Too many locals");
                }
                for op in body.get_operators_reader()? {
                    match op? {
                        Operator::BrTable { targets } => {
                            ensure!(targets.len() <= 65536, "Branch table too large")
                        }
                        Operator::Block { blockty }
                        | Operator::Loop { blockty }
                        | Operator::If { blockty } => {
                            ensure!(
                                matches!(blockty, BlockType::Empty)
                                    || matches!(blockty, BlockType::Type(t) if !t.is_reference_type()),
                                "Expected numeric block"
                            );
                        }
                        Operator::TypedSelect { .. }
                        | Operator::RefNull { .. }
                        | Operator::RefIsNull
                        | Operator::RefFunc { .. }
                        | Operator::TableFill { .. }
                        | Operator::TableGet { .. }
                        | Operator::TableSet { .. }
                        | Operator::TableGrow { .. }
                        | Operator::TableSize { .. }
                        | Operator::TableInit { .. }
                        | Operator::TableCopy { .. }
                        | Operator::ElemDrop { .. } => bail!("Unsupported table instruction"),
                        _ => {}
                    }
                }
            }
            _ => bail!("Unsupported game module section"),
        }
    }
    Ok(())
}

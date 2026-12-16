# PaperVault — Local Papercraft Manager, Catalog & Importer

[Português (PT-BR)](#português-pt-br) • [English (EN)](#english-en)

---

## Português (PT-BR)

O **PaperVault** é uma aplicação web local, bilíngue (**PT-BR / EN**) e portátil para organizar, catalogar, visualizar, empacotar e gerenciar coleções de **papercrafts** armazenadas diretamente em um **HD externo, pendrive ou pasta local** no Windows — **sem precisar instalar banco de dados, Node.js, Python ou servidor externo**.

### Requisitos e Compatibilidade
* **Sistema Operacional:** **Somente Windows** (Windows 10 ou Windows 11).
  * *Nota: O sistema depende de `.bat`, PowerShell nativo do Windows e `explorer.exe`, portanto **não é compatível com Linux ou macOS**.*
* **Navegador:** Chrome, Edge, Brave, Opera ou Firefox atualizados.
* **Instalações extras:** Nenhuma (tudo já vem embutido no Windows).

### Principais Recursos

* **Interface Bilíngue & Temas:** Botão **`PT / EN`** no topo para alternar o idioma da interface em tempo real (sem recarregar a página nem alterar seus dados) + alternador de **tema Escuro / Claro**.
* **Dashboard da Coleção:**
  * KPIs com total de modelos, arquivos, moldes (`.pdo`/`.pdf`) e espaço ocupado.
  * Gráfico rosca por tipo de arquivo, top extensões e resumo das 10 principais pastas.
  * **Busca de Duplicados (Tamanho + SHA-256):** Barra de progresso, botão **Abrir** em cada cópia para conferência visual antes de excluir, seleção automática de cópias extras (mantendo 1), limpeza de pastas vazias e opção de **ignorar grupos** no `catalogo.json`.
  * Botões para **excluir modelos ausentes** e **restaurar pastas ignoradas**.
* **Catálogo Visual:**
  * Capas leves em **WebP (`_capa.webp`)** salvas na pasta do modelo + cache local em **IndexedDB + RAM** (atualização automática via `lastModified`, sem precisar de `Ctrl + F5`) e `content-visibility: auto` nos cards.
  * Busca rápida pré-indexada com debounce + filtros por **Categoria**, **Coleção**, **Escala (`1:X`)**, **Status**, **Dificuldade** e **Formato**.
  * Modal completo com edição de metadados, progresso de páginas montadas, **Abrir Pasta no Explorer**, **Abrir PDF / Ver Imagem**, **Extrair `.zip`**, **`+ Adicionar Arquivos`** e **`Excluir`** arquivo individual.
* **Coleções (Aba Dedicada):**
  * Lista todas as coleções com contagem de modelos/concluídos, botão **Ver no Catálogo**, **Renomear/Unificar** em lote e **Remover** vínculo.
* **Descarregar (Aba Dedicada):**
  * Seleciona uma coleção, exibe painel com **total de modelos, concluídos, categorias usadas e tamanho em GB**, e gera o download em **`.zip`** por streaming organizado por **`Categoria/Modelo/...`**.
* **Importador Direto para a Mídia:**
  * **Escala obrigatória (`1:X`)** incluída no nome da pasta (`Categoria/Modelo (1-100)/`) + proteção `(2)`, `(3)` e alerta de nome duplicado em memória.
  * **3 Modos:** *Modelo Único*, *Em Lote (1 por arquivo)* e *Em Lote (1 por subpasta)*, com extração opcional de `.zip` e gravação byte a byte dos arquivos originais.

### Arquitetura e Performance
* **Servidor Local Multi-Thread (`server.ps1`):** PowerShell nativo com `RunspacePool`, varredura rápida via `.NET DirectoryInfo` + `StringBuilder`, scan cirúrgico por pasta (`?folder=...`), escrita protegida em `catalogo.json` e backup automático em `catalogo.backup.json` na abertura e no encerramento.
* **Abertura Instantânea em 2 Etapas:** Carrega a interface direto do `catalogo.json` enquanto verifica novidades no disco em segundo plano.

### Estrutura de Arquivos

    SuaPastaPapercrafts/
    ├── Abrir-PaperVault.bat     # Inicia o servidor local e abre o navegador
    ├── server.ps1               # Mini servidor HTTP multi-thread em PowerShell
    ├── index.html               # Estrutura da interface
    ├── styles.css               # Estilos (tema escuro e claro)
    ├── i18n.js                  # Dicionário e tradutor PT-BR / EN
    └── app.js                   # Lógica do sistema e cache IndexedDB

> Gerados automaticamente durante o uso: `catalogo.json`, `catalogo.backup.json` e `_capa.webp` dentro de cada pasta de modelo.

### Como Usar
1. Coloque os 6 arquivos na pasta principal dos seus papercrafts.
2. Dê **2 cliques em `Abrir-PaperVault.bat`**.
3. Ao terminar, clique em **"Desligar Servidor"** no menu lateral para salvar o backup final e encerrar.

---

## English (EN)

**PaperVault** is a portable, bilingual (**PT-BR / EN**), offline-first local web application to organize, catalog, preview, bundle, and manage **papercraft** collections stored directly on an **external HDD, USB flash drive, or local folder** on Windows — **with zero external installations (no database, Node.js, Python, or third-party servers required)**.

### Requirements & Compatibility
* **Operating System:** **Windows Only** (Windows 10 or Windows 11).
  * *Note: The local server relies on `.bat`, Windows PowerShell, and `explorer.exe`, so **Linux and macOS are not supported**.*
* **Browser:** Up-to-date Chrome, Edge, Brave, Opera, or Firefox.
* **Extra dependencies:** None (everything is built into Windows).

### Key Features

* **Bilingual UI & Themes:** Top-bar **`PT / EN`** toggle switches the entire interface language instantly (without reloading or modifying your stored catalog data) + **Dark / Light** theme switch.
* **Collection Dashboard:**
  * KPIs for total models, files, templates (`.pdo`/`.pdf`), and disk space used.
  * File-type donut chart, top extensions, and top 10 folders summary.
  * **Duplicate Finder (Size + SHA-256):** Progress bar, **Open** button on each copy to inspect before deleting, one-click extra copy selection (keeping 1), empty-folder cleanup, and persistent **ignore group** support in `catalogo.json`.
  * Quick actions to **remove missing entries** and **restore ignored folders**.
* **Visual Catalog:**
  * Lightweight **WebP thumbnails (`_capa.webp`)** stored inside each model folder + **IndexedDB & RAM cache** (auto-versioned via `lastModified`, no `Ctrl + F5` needed) and CSS `content-visibility: auto`.
  * Pre-indexed debounced search + filters for **Category**, **Collection**, **Scale (`1:X`)**, **Status**, **Difficulty**, and **File Type**.
  * Detail & Edit modal with metadata editing, assembled pages progress, **Open in Windows Explorer**, **Open PDF / View Image**, **Extract `.zip`**, **`+ Add Files`**, and per-file **`Delete`**.
* **Collections (Dedicated Tab):**
  * View all collections with model/completed counts, **View in Catalog** shortcut, bulk **Rename/Merge**, and **Unlink**.
* **Download Collection as `.zip` (Dedicated Tab):**
  * Displays collection stats (**models, completed, categories used, total size in GB**) and streams a **`.zip`** archive organized as **`Category/Model/...`**.
* **Direct Media Importer:**
  * **Required Scale (`1:X`)** embedded in folder names (`Category/Model (1-100)/`) + `(2)`, `(3)` collision protection and in-memory duplicate-name warning.
  * **3 Import Modes:** *Single Model*, *Batch (1 model per file)*, and *Batch (1 model per subfolder)*, with optional `.zip` extraction and lossless byte-for-byte file copy.

### Architecture & Performance
* **Multi-Threaded Local Server (`server.ps1`):** Native Windows PowerShell `RunspacePool`, fast `.NET DirectoryInfo` + `StringBuilder` scanning, surgical single-folder scan (`?folder=...`), thread-safe `catalogo.json` writes, and automatic `catalogo.backup.json` on startup and shutdown.
* **Two-Stage Instant Boot:** Renders UI immediately from `catalogo.json` while scanning the drive for changes in the background.

### File Structure

    YourPapercraftsFolder/
    ├── Abrir-PaperVault.bat     # Starts the local server and opens your browser
    ├── server.ps1               # Multi-threaded PowerShell HTTP server
    ├── index.html               # Application markup
    ├── styles.css               # Dark & light themes
    ├── i18n.js                  # PT-BR / EN translation dictionary
    └── app.js                   # Frontend logic and IndexedDB cover cache

> Automatically generated during use: `catalogo.json`, `catalogo.backup.json`, and `_capa.webp` inside each model folder.

### Quick Start
1. Place all 6 files in the root of your papercrafts folder.
2. Double-click **`Abrir-PaperVault.bat`**.
3. When finished, click **"Stop Server" / "Desligar Servidor"** in the sidebar to save the final backup and shut down cleanly.
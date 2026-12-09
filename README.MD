# PaperVault — Gestor, Dashboard, Catálogo & Importador Local de Papercrafts

O **PaperVault** é uma aplicação web local e portátil para organizar, catalogar, visualizar e gerenciar coleções de **papercrafts** armazenadas diretamente em um **HD externo, pendrive ou pasta local** no Windows — **sem precisar instalar banco de dados, Node.js, Python ou servidor externo**.

---

## Principais Recursos

### 1. Dashboard da Coleção
* **Indicadores (KPIs):** Total de modelos no catálogo, total de arquivos, quantidade de moldes (`.pdo` e `.pdf`) e espaço total ocupado.
* **Distribuição por Tipo de Arquivo:** Gráfico rosca em SVG separando Pepakura (`.pdo`), Documentos (`.pdf`), Imagens/Texturas, Compactados (`.zip`, `.rar`, `.7z`) e arquivos 3D/Vetores.
* **Saúde do Catálogo & Mídia:**
  * Detector de **arquivos duplicados** comparando **tamanho + hash SHA-256** (com opção de marcar cópias extras mantendo 1, excluir arquivos + limpar pastas vazias e **ignorar grupos** salvando a escolha no `catalogo.json`).
  * Botão rápido para **excluir modelos ausentes** (cujas pastas foram removidas do disco).
  * Opção para **restaurar pastas ignoradas**.
* **Resumo de Pastas & Top Extensões:** Lista das 10 principais pastas (com busca e ordenação) e formatos mais frequentes.
* **Barra de Progresso Global:** Indicador de carregamento em tempo real ideal para mídias mais lentas (pendrives / HDs externos).

### 2. Catálogo Visual
* **Cards com Capas Automáticas:** Detecta imagens na pasta do modelo (priorizando nomes como `cover`, `capa`, `preview`, `01`) e gera miniaturas leves em cache dentro do `catalogo.json` sem alterar as imagens originais.
* **Busca e Filtros Combinados:** Busca por título, pasta, coleção, escala, papel, tags ou anotações; filtros por **Categoria**, **Coleção**, **Escala (`1:X`)**, **Status**, **Dificuldade** e **Formato**.
* **Modal de Detalhes e Edição:**
  * Edite título, categoria (com opção de mover a pasta física no HD), **Coleção** (`<select>` reutilizável + criar nova), status de montagem, dificuldade, **escala (`1:X`)**, **progresso de páginas montadas**, papel/gramatura, tags e anotações.
  * **Visualização direta:** Abra `.pdf` e imagens originais direto pelo navegador, troque a capa por qualquer imagem da pasta ou envie uma capa personalizada.
  * **Ações no Windows:** Botão **"Abrir Pasta no Explorer"** e botão **"Extrair `.zip`"** direto na lista de arquivos do projeto.
  * **Remoção Segura:** Escolha entre *Ignorar no Catálogo* (mantém os arquivos no disco) ou *Apagar Pasta* (remove os arquivos físicos com confirmação).

### 3. Importador Direto para a Mídia
* **Modo Único ou Modo em Lote:**
  * **Modo Único:** Importa vários arquivos ou uma pasta inteira (preservando subpastas internas como `Texturas/`) para um único modelo.
  * **Modo em Lote (`1 modelo por arquivo`):** Cria uma subpasta separada para cada arquivo dentro da categoria escolhida (arquivos com mesmo nome base, como `modelo.pdf` e `modelo.jpg`, são agrupados juntos automaticamente) aplicando os metadados preenchidos em todos eles.
* **Extração Automática:** Opção para descompactar arquivos `.zip` automaticamente no destino (e opcionalmente remover o `.zip` após extrair).
* **Arquivos 100% Originais:** Todos os arquivos importados são gravados byte a byte, sem compactação ou perda de qualidade.

---

## Como Funciona a Arquitetura

Por restrições de segurança dos navegadores em páginas abertas via `file://`, o PaperVault acompanha um **mini servidor HTTP local em PowerShell nativo do Windows** (`server.ps1`), que roda apenas localmente em `http://127.0.0.1:8765` enquanto a janela estiver aberta:

* Lê os arquivos e pastas do diretório onde está localizado;
* Entrega a interface (`index.html`, `styles.css`, `app.js`) e permite abrir PDFs/imagens locais;
* Atualiza automaticamente o **`catalogo.json`** na mesma pasta e cria um **`catalogo.backup.json`** antes de cada alteração.

---

## Estrutura de Arquivos

Coloque os 5 arquivos abaixo na raiz da sua pasta de papercrafts (no HD, pendrive ou PC):

```text
SuaPastaPapercrafts/
├── Abrir-PaperVault.bat     # Atalho para iniciar o servidor e abrir o navegador
├── server.ps1               # Mini servidor local em PowerShell (nativo do Windows)
├── index.html               # Estrutura da interface
├── styles.css               # Estilos (tema escuro e claro)
└── app.js                   # Lógica do Dashboard, Catálogo, Importador e Duplicados
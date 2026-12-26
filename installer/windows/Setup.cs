// SPDX-License-Identifier: MPL-2.0
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using Forms = System.Windows.Forms;

internal sealed class Setup
{
    readonly InstallEngine engine;
    internal readonly Window View;
    readonly int lang;
    bool expanded, busy;
    string folderName;
    int exitCode = 1;

    // 0: zh-CN, 1: zh-TW, 2: en-US, 3: ja-JP, 4: ko-KR, 5: fr-FR,
    // 6: de-DE, 7: es-ES, 8: ru-RU, 9: pt-BR, 10: it-IT
    static readonly Dictionary<string, string[]> Strings = new Dictionary<string, string[]>
    {
        { "title", new[] {
            "鸿宝书安装",
            "鴻寶書安裝",
            "HongBaoShu Setup",
            "HongBaoShu セットアップ",
            "HongBaoShu 설치",
            "Installation de HongBaoShu",
            "HongBaoShu-Setup",
            "Instalación de HongBaoShu",
            "Установка HongBaoShu",
            "Instalação do HongBaoShu",
            "Installazione di HongBaoShu"
        } },
        { "version", new[] {
            "版本 ",
            "版本 ",
            "Version ",
            "バージョン ",
            "버전 ",
            "Version ",
            "Version ",
            "Versión ",
            "Версия ",
            "Versão ",
            "Versione "
        } },
        { "requires", new[] {
            "  ·  需 ",
            "  ·  需 ",
            "  ·  Requires ",
            "  ·  必要容量 ",
            "  ·  필요 ",
            "  ·  Requis : ",
            "  ·  Erforderlich: ",
            "  ·  Requiere ",
            "  ·  Требуется ",
            "  ·  Requer ",
            "  ·  Richiede "
        } },
        { "minimize", new[] {
            "最小化",
            "最小化",
            "Minimize",
            "最小化",
            "최소화",
            "Réduire",
            "Minimieren",
            "Minimizar",
            "Свернуть",
            "Minimizar",
            "Riduci a icona"
        } },
        { "close", new[] {
            "关闭",
            "關閉",
            "Close",
            "閉じる",
            "닫기",
            "Fermer",
            "Schließen",
            "Cerrar",
            "Закрыть",
            "Fechar",
            "Chiudi"
        } },
        { "install", new[] {
            "安装",
            "安裝",
            "Install",
            "インストール",
            "설치",
            "Installer",
            "Installieren",
            "Instalar",
            "Установить",
            "Instalar",
            "Installa"
        } },
        { "options", new[] {
            "安装选项",
            "安裝選項",
            "Installation options",
            "インストールオプション",
            "설치 옵션",
            "Options d'installation",
            "Installationsoptionen",
            "Opciones de instalación",
            "Параметры установки",
            "Opções de instalação",
            "Opzioni di installazione"
        } },
        { "location", new[] {
            "安装位置",
            "安裝位置",
            "Install location",
            "インストール先",
            "설치 위치",
            "Emplacement",
            "Installationsort",
            "Ubicación",
            "Папка установки",
            "Local de instalação",
            "Percorso"
        } },
        { "account", new[] {
            "仅当前用户",
            "僅目前使用者",
            "Current account only",
            "現在のユーザーのみ",
            "현재 사용자만",
            "Compte actuel",
            "Nur aktuelles Konto",
            "Solo esta cuenta",
            "Только для вас",
            "Só esta conta",
            "Solo account attuale"
        } },
        { "help", new[] {
            "浏览时自动补上应用文件夹名。可直接修改完整路径，请使用空文件夹或原安装目录。",
            "瀏覽時會自動補上應用程式資料夾名稱。可直接修改完整路徑，請使用空資料夾或原安裝目錄。",
            "Browsing adds the app folder. Edit the full path to rename it. Choose an empty folder or the existing installation.",
            "参照時はアプリフォルダ名が自動追加されます。フルパスを直接編集でき、空のフォルダまたは既存のインストール先を指定してください。",
            "찾아보기 시 앱 폴더 이름이 자동 추가됩니다. 전체 경로를 직접 수정할 수 있으며, 빈 폴더나 기존 설치 폴더를 선택하세요.",
            "Parcourir ajoute le dossier de l'application. Modifiez le chemin complet pour le renommer. Choisissez un dossier vide ou l'installation existante.",
            "Beim Durchsuchen wird der App-Ordner ergänzt. Bearbeiten Sie den vollständigen Pfad zum Umbenennen. Wählen Sie einen leeren Ordner oder die vorhandene Installation.",
            "Al examinar se añade la carpeta de la aplicación. Edite la ruta completa para cambiar el nombre. Elija una carpeta vacía o la instalación existente.",
            "При выборе добавляется папка приложения. Измените полный путь для переименования. Укажите пустую папку или текущую установку.",
            "Procurar adiciona a pasta do aplicativo. Edite o caminho completo para renomear. Escolha uma pasta vazia ou a instalação existente.",
            "Sfoglia aggiunge la cartella dell'app. Modifica il percorso completo per rinominarla. Scegli una cartella vuota o l'installazione esistente."
        } },
        { "helpName", new[] {
            "安装位置说明",
            "安裝位置說明",
            "About the location",
            "インストール先の説明",
            "설치 위치 안내",
            "À propos de l'emplacement",
            "Info zum Installationsort",
            "Acerca de la ubicación",
            "О папке установки",
            "Sobre o local",
            "Info sul percorso"
        } },
        { "browse", new[] {
            "浏览",
            "瀏覽",
            "Browse",
            "参照",
            "찾아보기",
            "Parcourir",
            "Durchsuchen",
            "Examinar",
            "Обзор",
            "Procurar",
            "Sfoglia"
        } },
        { "shortcut", new[] {
            "在桌面创建快捷方式",
            "在桌面建立捷徑",
            "Create a desktop shortcut",
            "デスクトップにショートカットを作成",
            "바탕 화면에 바로 가기 만들기",
            "Créer un raccourci sur le bureau",
            "Desktopverknüpfung erstellen",
            "Crear acceso directo en el escritorio",
            "Создать ярлык на рабочем столе",
            "Criar atalho na área de trabalho",
            "Crea collegamento sul desktop"
        } },
        { "notice", new[] {
            "安装说明与隐私",
            "安裝說明與隱私",
            "Installation and privacy",
            "インストールとプライバシー",
            "설치 안내 및 개인정보",
            "Installation et confidentialité",
            "Installation und Datenschutz",
            "Instalación y privacidad",
            "Установка и конфиденциальность",
            "Instalação e privacidade",
            "Installazione e privacy"
        } },
        { "back", new[] {
            "返回",
            "返回",
            "Back",
            "戻る",
            "뒤로",
            "Retour",
            "Zurück",
            "Atrás",
            "Назад",
            "Voltar",
            "Indietro"
        } },
        { "policyTitle", new[] {
            "安装说明与隐私",
            "安裝說明與隱私",
            "Installation and privacy",
            "インストールとプライバシー",
            "설치 안내 및 개인정보",
            "Installation et confidentialité",
            "Installation und Datenschutz",
            "Instalación y privacidad",
            "Установка и конфиденциальность",
            "Instalação e privacidade",
            "Installazione e privacy"
        } },
        { "busyHint", new[] {
            "安装过程中请勿关闭电脑。此阶段无法安全中止。",
            "安裝過程中請勿關閉電腦。此階段無法安全中止。",
            "Keep the computer on. Setup cannot safely stop during this step.",
            "インストール中はパソコンの電源を切らないでください。この段階では安全に中止できません。",
            "설치 중에는 컴퓨터를 끄지 마세요. 이 단계에서는 안전하게 중단할 수 없습니다.",
            "Laissez l'ordinateur allumé. L'installation ne peut pas être interrompue en toute sécurité à cette étape.",
            "Lassen Sie den Computer eingeschaltet. Das Setup kann in diesem Schritt nicht sicher abgebrochen werden.",
            "Mantenga el equipo encendido. La instalación no puede detenerse de forma segura en este paso.",
            "Не выключайте компьютер. На этом этапе установку нельзя безопасно прервать.",
            "Mantenha o computador ligado. A instalação não pode ser interrompida com segurança nesta etapa.",
            "Tieni acceso il computer. L'installazione non può essere interrotta in modo sicuro in questa fase."
        } },
        { "success", new[] {
            "已安装到这台电脑",
            "已安裝到此電腦",
            "Installed on this computer",
            "このパソコンにインストールされました",
            "이 컴퓨터에 설치되었습니다",
            "Installé sur cet ordinateur",
            "Auf diesem Computer installiert",
            "Instalado en este equipo",
            "Установлено на этот компьютер",
            "Instalado neste computador",
            "Installato su questo computer"
        } },
        { "launch", new[] {
            "打开鸿宝书",
            "開啟鴻寶書",
            "Open HongBaoShu",
            "HongBaoShu を開く",
            "HongBaoShu 열기",
            "Ouvrir HongBaoShu",
            "HongBaoShu öffnen",
            "Abrir HongBaoShu",
            "Открыть HongBaoShu",
            "Abrir HongBaoShu",
            "Apri HongBaoShu"
        } },
        { "failureTitle", new[] {
            "安装没有完成",
            "安裝未完成",
            "Installation did not complete",
            "インストールを完了できませんでした",
            "설치가 완료되지 않았습니다",
            "L'installation n'a pas abouti",
            "Installation nicht abgeschlossen",
            "La instalación no se completó",
            "Установка не завершена",
            "A instalação não foi concluída",
            "Installazione non completata"
        } },
        { "retry", new[] {
            "重试",
            "重試",
            "Retry",
            "再試行",
            "다시 시도",
            "Réessayer",
            "Erneut versuchen",
            "Reintentar",
            "Повторить",
            "Tentar novamente",
            "Riprova"
        } },
        { "change", new[] {
            "更改安装位置",
            "變更安裝位置",
            "Change location",
            "場所を変更",
            "위치 변경",
            "Changer d'emplacement",
            "Ort ändern",
            "Cambiar ubicación",
            "Изменить папку",
            "Alterar local",
            "Cambia percorso"
        } },
        { "diagnostics", new[] {
            "安装诊断",
            "安裝診斷",
            "Setup diagnostics",
            "セットアップ診断",
            "설치 진단",
            "Diagnostics d'installation",
            "Setup-Diagnose",
            "Diagnóstico de instalación",
            "Диагностика установки",
            "Diagnóstico da instalação",
            "Diagnostica installazione"
        } },
        { "free", new[] {
            "可用 ",
            "可用 ",
            "Free ",
            "空き ",
            "사용 가능 ",
            "Libre : ",
            "Frei: ",
            "Libre: ",
            "Свободно: ",
            "Livre: ",
            "Libero: "
        } },
        { "browseDesc", new[] {
            "选择安装位置",
            "選擇安裝位置",
            "Select an installation folder",
            "インストール先フォルダを選択",
            "설치 폴더 선택",
            "Sélectionner un dossier d'installation",
            "Installationsordner auswählen",
            "Seleccione una carpeta de instalación",
            "Выберите папку для установки",
            "Selecione uma pasta de instalação",
            "Seleziona una cartella di installazione"
        } },
        { "policyLocationBody", new[] {
            "仅为当前用户安装。安装程序会注册鸿宝书链接，并将鸿宝书加入 Markdown 文件的「打开方式」，保留现有默认应用。",
            "僅為目前使用者安裝。安裝程式會註冊鴻寶書連結，並將鴻寶書加入 Markdown 檔案的「開啟方式」，保留現有預設應用程式。",
            "Setup installs for this account, registers HongBaoShu links and adds HongBaoShu to Open With for Markdown files. Your default app stays the same.",
            "現在のユーザー専用にインストールします。HongBaoShu リンクを登録し、Markdown ファイルの「プログラムから開く」に追加します。既定のアプリは変更されません。",
            "현재 사용자 계정으로만 설치합니다. HongBaoShu 링크를 등록하고 Markdown 파일의 '연결 프로그램'에 추가하며 기존 기본 앱은 유지됩니다.",
            "L'installation s'effectue pour ce compte, enregistre les liens HongBaoShu et ajoute HongBaoShu à « Ouvrir avec » pour les fichiers Markdown. Votre application par défaut reste inchangée.",
            "Die Installation erfolgt für dieses Konto, registriert HongBaoShu-Links und fügt HongBaoShu zu „Öffnen mit“ für Markdown-Dateien hinzu. Ihre Standard-App bleibt unverändert.",
            "Se instala para esta cuenta, registra los enlaces de HongBaoShu y lo añade a «Abrir con» para archivos Markdown. Su aplicación predeterminada no cambia.",
            "Установка выполняется для текущей учётной записи, регистрирует ссылки HongBaoShu и добавляет его в «Открыть с помощью» для файлов Markdown. Приложение по умолчанию не меняется.",
            "Instala apenas para esta conta, registra os links do HongBaoShu e adiciona o HongBaoShu em \"Abrir com\" para arquivos Markdown. Seu aplicativo padrão permanece o mesmo.",
            "L'installazione è per questo account, registra i link HongBaoShu e aggiunge HongBaoShu a \"Apri con\" per i file Markdown. L'app predefinita rimane invariata."
        } },
        { "policyHeading", new[] {
            "隐私说明",
            "隱私說明",
            "Privacy policy",
            "プライバシーポリシー",
            "개인정보 처리방침",
            "Politique de confidentialité",
            "Datenschutzhinweis",
            "Política de privacidad",
            "Политика конфиденциальности",
            "Política de privacidade",
            "Informativa sulla privacy"
        } },
        { "stageFinishing", new[] {
            "正在完成安装",
            "正在完成安裝",
            "Finishing installation",
            "インストールを完了しています",
            "설치를 완료하는 중",
            "Finalisation de l'installation",
            "Installation wird abgeschlossen",
            "Finalizando la instalación",
            "Завершение установки",
            "Concluindo a instalação",
            "Completamento dell'installazione"
        } },
        { "stagePreparing", new[] {
            "正在准备并解压程序文件",
            "正在準備並解壓縮程式檔案",
            "Preparing and unpacking files",
            "ファイルを準備・展開しています",
            "파일을 준비하고 압축을 푸는 중",
            "Préparation et extraction des fichiers",
            "Dateien werden vorbereitet und entpackt",
            "Preparando y extrayendo archivos",
            "Подготовка и распаковка файлов",
            "Preparando e extraindo arquivos",
            "Preparazione ed estrazione dei file"
        } },
        { "stageCopying", new[] {
            "正在复制程序文件",
            "正在複製程式檔案",
            "Copying application files",
            "アプリファイルをコピーしています",
            "앱 파일을 복사하는 중",
            "Copie des fichiers de l'application",
            "Anwendungsdateien werden kopiert",
            "Copiando archivos de la aplicación",
            "Копирование файлов приложения",
            "Copiando arquivos do aplicativo",
            "Copia dei file dell'applicazione"
        } },
        { "details", new[] {
            "详细信息",
            "詳細資訊",
            "Details",
            "詳細",
            "세부 정보",
            "Détails",
            "Details",
            "Detalles",
            "Подробности",
            "Detalhes",
            "Dettagli"
        } },
        { "desktop", new[] {
            "桌面",
            "桌面",
            "Desktop",
            "デスクトップ",
            "바탕 화면",
            "Bureau",
            "Desktop",
            "Escritorio",
            "Рабочий стол",
            "Área de trabalho",
            "Desktop"
        } },
        { "startMenu", new[] {
            "开始菜单",
            "開始功能表",
            "Start menu",
            "スタートメニュー",
            "시작 메뉴",
            "Menu Démarrer",
            "Startmenü",
            "Menú Inicio",
            "Меню «Пуск»",
            "Menu Iniciar",
            "Menu Start"
        } },
        { "shortcuts", new[] {
            "快捷方式　",
            "捷徑　",
            "Shortcuts  ",
            "ショートカット  ",
            "바로 가기  ",
            "Raccourcis  ",
            "Verknüpfungen  ",
            "Accesos directos  ",
            "Ярлыки  ",
            "Atalhos  ",
            "Collegamenti  "
        } },
        { "errOccupied", new[] {
            "目录已有其他文件，或原安装目录无法确认。请检查原安装位置，或选择新的空文件夹。",
            "目錄已有其他檔案，或無法確認原安裝目錄。請檢查原安裝位置，或選擇新的空資料夾。",
            "The folder contains other files or the previous installation could not be verified. Check the previous location or choose an empty folder.",
            "フォルダに他のファイルがあるか、以前のインストール先を確認できません。元の場所を確認するか、空のフォルダを選択してください。",
            "폴더에 다른 파일이 있거나 기존 설치를 확인할 수 없습니다. 기존 위치를 확인하거나 빈 폴더를 선택하세요.",
            "Ce dossier contient d'autres fichiers ou l'installation précédente n'a pas pu être vérifiée. Vérifiez l'emplacement précédent ou choisissez un dossier vide.",
            "Der Ordner enthält andere Dateien oder die vorherige Installation konnte nicht geprüft werden. Prüfen Sie den bisherigen Ort oder wählen Sie einen leeren Ordner.",
            "La carpeta contiene otros archivos o no se pudo verificar la instalación anterior. Revise la ubicación anterior o elija una carpeta vacía.",
            "В папке есть другие файлы или не удалось проверить прежнюю установку. Проверьте прежнее расположение или выберите пустую папку.",
            "A pasta contém outros arquivos ou a instalação anterior não pôde ser verificada. Verifique o local anterior ou escolha uma pasta vazia.",
            "La cartella contiene altri file o l'installazione precedente non è verificabile. Controlla il percorso precedente o scegli una cartella vuota."
        } },
        { "errInvalidPath", new[] {
            "请指定有效的应用文件夹，不能直接安装到磁盘根目录。",
            "請指定有效的應用程式資料夾，不能直接安裝到磁碟根目錄。",
            "Choose a valid app folder below the drive root.",
            "ドライブのルート直下ではない有効なアプリフォルダを指定してください。",
            "드라이브 루트 아래의 유효한 앱 폴더를 지정하세요.",
            "Choisissez un dossier d'application valide sous la racine du lecteur.",
            "Wählen Sie einen gültigen App-Ordner unterhalb des Stammverzeichnisses.",
            "Elija una carpeta de aplicación válida fuera de la raíz de la unidad.",
            "Укажите корректную папку приложения, не корень диска.",
            "Escolha uma pasta de aplicativo válida abaixo da raiz da unidade.",
            "Scegli una cartella app valida sotto la radice dell'unità."
        } },
        { "errNoSpace", new[] {
            "目标磁盘空间不足。请清理空间或选择其他磁盘。",
            "目標磁碟空間不足。請清理空間或選擇其他磁碟。",
            "Free up space or choose a different drive.",
            "ディスク容量が不足しています。空き容量を増やすか別のドライブを選択してください。",
            "디스크 공간이 부족합니다. 공간을 확보하거나 다른 드라이브를 선택하세요.",
            "Libérez de l'espace ou choisissez un autre lecteur.",
            "Geben Sie Speicherplatz frei oder wählen Sie ein anderes Laufwerk.",
            "Libere espacio o elija otra unidad.",
            "Недостаточно места на диске. Освободите место или выберите другой диск.",
            "Libere espaço ou escolha outra unidade.",
            "Spazio su disco insufficiente. Libera spazio o scegli un'altra unità."
        } },
        { "errRunning", new[] {
            "请保存工作并关闭正在运行的鸿宝书，然后重试。",
            "請儲存工作並關閉正在執行的鴻寶書，然後重試。",
            "Save your work and close HongBaoShu before retrying.",
            "作業を保存して実行中の HongBaoShu を閉じてから再試行してください。",
            "작업을 저장하고 실행 중인 HongBaoShu를 닫은 후 다시 시도하세요.",
            "Enregistrez votre travail et fermez HongBaoShu avant de réessayer.",
            "Speichern Sie Ihre Arbeit, schließen Sie HongBaoShu und versuchen Sie es erneut.",
            "Guarde su trabajo y cierre HongBaoShu antes de reintentar.",
            "Сохраните работу, закройте HongBaoShu и повторите попытку.",
            "Salve seu trabalho e feche o HongBaoShu antes de tentar novamente.",
            "Salva il lavoro e chiudi HongBaoShu prima di riprovare."
        } },
        { "errDenied", new[] {
            "当前账户无法访问该目录，请检查权限或更换位置。",
            "目前帳戶無法存取該目錄，請檢查權限或更換位置。",
            "Check folder permissions or choose another location.",
            "このフォルダにアクセスできません。権限を確認するか別の場所を選択してください。",
            "이 폴더에 접근할 수 없습니다. 권한을 확인하거나 다른 위치를 선택하세요.",
            "Vérifiez les autorisations du dossier ou choisissez un autre emplacement.",
            "Prüfen Sie die Ordnerberechtigungen oder wählen Sie einen anderen Ort.",
            "Compruebe los permisos de la carpeta o elija otra ubicación.",
            "Проверьте права доступа к папке или выберите другое расположение.",
            "Verifique as permissões da pasta ou escolha outro local.",
            "Controlla le autorizzazioni della cartella o scegli un altro percorso."
        } },
        { "errDefault", new[] {
            "安装程序未能确认完成。请检查磁盘空间、文件占用和目录权限后重试。",
            "安裝程式未能確認完成。請檢查磁碟空間、檔案占用與目錄權限後重試。",
            "Setup could not confirm completion. Check disk space, open files and folder permissions, then retry.",
            "完了を確認できませんでした。空き容量、使用中のファイル、フォルダ権限を確認して再試行してください。",
            "설치 완료를 확인할 수 없습니다. 디스크 공간, 열린 파일 및 폴더 권한을 확인한 후 다시 시도하세요.",
            "L'installation n'a pas pu être confirmée. Vérifiez l'espace disque, les fichiers ouverts et les autorisations, puis réessayez.",
            "Der Abschluss konnte nicht bestätigt werden. Prüfen Sie Speicherplatz, geöffnete Dateien und Ordnerberechtigungen und versuchen Sie es erneut.",
            "No se pudo confirmar la instalación. Compruebe el espacio en disco, los archivos abiertos y los permisos, y reintente.",
            "Не удалось подтвердить завершение установки. Проверьте место на диске, открытые файлы и права доступа, затем повторите.",
            "Não foi possível confirmar a conclusão. Verifique espaço em disco, arquivos abertos e permissões da pasta e tente novamente.",
            "Impossibile confermare il completamento. Controlla spazio su disco, file aperti e autorizzazioni della cartella, poi riprova."
        } }
    };

    static int ResolveLanguage(string raw)
    {
        string value = string.IsNullOrWhiteSpace(raw) ? CultureInfo.CurrentUICulture.Name : raw;
        if (string.IsNullOrWhiteSpace(value)) return 2;
        string norm = value.Trim().Replace('_', '-').ToLowerInvariant();
        if (norm == "2052" || norm == "4" || norm == "4100" ||
            norm.StartsWith("zh-cn") || norm.StartsWith("zh-hans") || norm.StartsWith("zh-sg")) return 0;
        if (norm == "1028" || norm == "3076" || norm == "5124" ||
            norm.StartsWith("zh-tw") || norm.StartsWith("zh-hk") || norm.StartsWith("zh-mo") || norm.StartsWith("zh-hant")) return 1;
        if (norm == "1041" || norm.StartsWith("ja")) return 3;
        if (norm == "1042" || norm.StartsWith("ko")) return 4;
        if (norm == "1036" || norm.StartsWith("fr")) return 5;
        if (norm == "1031" || norm.StartsWith("de")) return 6;
        if (norm == "3082" || norm == "1034" || norm.StartsWith("es")) return 7;
        if (norm == "1049" || norm.StartsWith("ru")) return 8;
        if (norm == "1046" || norm == "2070" || norm.StartsWith("pt")) return 9;
        if (norm == "1040" || norm.StartsWith("it")) return 10;
        return 2;
    }

    [STAThread]
    static int Main(string[] args)
    {
        var engine = new InstallEngine();
        if (args.Length == 1 && args[0] == "--check")
        {
            if (InstallEngine.Setting("TICKET") != "" && InstallEngine.Setting("TARGET") != engine.Initial)
                return InstallEngine.InvalidPath;
            return engine.Prepare();
        }
        if (engine.Package.Length == 0 || engine.Brand.Length == 0) return 2;
        try
        {
            var app = new Application();
            var setup = new Setup(engine);
            app.Run(setup.View);
            return setup.exitCode;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.GetBaseException().Message, "鸿宝书 · HongBaoShu", MessageBoxButton.OK, MessageBoxImage.Error);
            return 2;
        }
    }

    static Stream Resource(string name) { return Assembly.GetExecutingAssembly().GetManifestResourceStream(name); }
    string T(string key)
    {
        string[] values;
        if (!Strings.TryGetValue(key, out values) || values.Length == 0) return key;
        return lang >= 0 && lang < values.Length ? values[lang] : values[2];
    }
    T Find<T>(string name) where T : FrameworkElement { return (T)View.FindName(name); }
    Button Button(string name) { return Find<Button>(name); }
    TextBlock Label(string name) { return Find<TextBlock>(name); }
    TextBox PathBox { get { return Find<TextBox>("Path"); } }
    CheckBox Shortcut { get { return Find<CheckBox>("Shortcut"); } }
    void Show(string name, bool on) { Find<FrameworkElement>(name).Visibility = on ? Visibility.Visible : Visibility.Collapsed; }

    internal Setup(InstallEngine model)
    {
        engine = model;
        lang = ResolveLanguage(InstallEngine.Setting("LANGUAGE"));
        using (var stream = Resource("Setup.xaml")) View = (Window)XamlReader.Load(stream);
        View.Title = T("title");
        Label("BrandTitle").Text = lang == 0 ? "鸿宝书" : (lang == 1 ? "鴻寶書" : "HongBaoShu");
        var logo = new BitmapImage();
        using (var stream = Resource("Mark.png"))
        {
            logo.BeginInit();
            logo.CacheOption = BitmapCacheOption.OnLoad;
            logo.StreamSource = stream;
            logo.EndInit();
        }
        View.Icon = Find<Image>("Mark").Source = Find<Image>("SmallMark").Source = logo;
        Label("Version").Text = T("version") + InstallEngine.Setting("VERSION") +
            (engine.Bytes > 0 ? T("requires") + Size(engine.Bytes) : "");
        AutomationProperties.SetName(Button("Minimize"), T("minimize"));
        AutomationProperties.SetName(Button("Dismiss"), T("close"));
        Button("Minimize").Click += delegate { View.WindowState = WindowState.Minimized; };
        Button("Dismiss").Click += delegate { View.Close(); };
        Find<Grid>("TitleBar").MouseLeftButtonDown += delegate(object sender, MouseButtonEventArgs e) {
            if (e.OriginalSource == sender && e.ButtonState == MouseButtonState.Pressed) View.DragMove();
        };
        View.Closing += (s, e) => { if (busy) e.Cancel = true; };
        View.PreviewKeyDown += Escape;
        Button("Install").Content = T("install");
        Button("Install").Click += delegate { Install(); };
        View.ContentRendered += delegate { Button("Install").Focus(); };
        Label("ToggleText").Text = T("options");
        AutomationProperties.SetName(Button("Toggle"), Label("ToggleText").Text);
        Button("Toggle").Click += delegate { Expand(!expanded); };
        Expand(false, false);
        Label("Location").Text = T("location");
        Label("Account").Text = T("account");
        var help = T("help");
        AutomationProperties.SetName(Button("Help"), T("helpName"));
        AutomationProperties.SetHelpText(Button("Help"), help);
        var tip = new ToolTip { PlacementTarget = Button("Help"), MaxWidth = 350 };
        tip.Content = new TextBlock { Text = help, TextWrapping = TextWrapping.Wrap, MaxWidth = 320 };
        Button("Help").ToolTip = tip;
        Button("Help").GotKeyboardFocus += delegate { tip.IsOpen = true; };
        Button("Help").LostKeyboardFocus += delegate { tip.IsOpen = false; };
        Button("Help").Click += delegate { tip.IsOpen = true; };
        AutomationProperties.SetLabeledBy(PathBox, Label("Location"));
        folderName = engine.Brand;
        PathBox.Text = engine.Initial;
        CommitPath();
        PathBox.LostKeyboardFocus += delegate { CommitPath(); };
        Button("Browse").Content = T("browse");
        Button("Browse").Click += delegate { Browse(); };
        Shortcut.Content = T("shortcut");
        Shortcut.IsChecked = InstallEngine.Setting("SHORTCUT") != "0";
        Label("NoticeText").Text = T("notice");
        AutomationProperties.SetName(Button("Notice"), Label("NoticeText").Text);
        Button("Notice").Click += delegate { Policy(true); };
        Label("BackText").Text = T("back");
        AutomationProperties.SetName(Button("Back"), Label("BackText").Text);
        Button("Back").Click += delegate { Policy(false); };
        Label("PolicyTitle").Text = T("policyTitle");
        AutomationProperties.SetLabeledBy(Find<RichTextBox>("Policy"), Label("PolicyTitle"));
        Label("BusyHint").Text = T("busyHint");
        Label("Success").Text = T("success");
        Button("Launch").Content = T("launch");
        Button("Launch").Click += delegate { exitCode = 10; View.Close(); };
        Label("FailureTitle").Text = T("failureTitle");
        Button("Retry").Content = T("retry");
        Button("Retry").Click += delegate { Install(); };
        Button("Change").Content = T("change");
        Button("Change").Click += delegate { Screen("Ready"); Expand(true, false); PathBox.Focus(); PathBox.SelectAll(); };
        Button("Details").Click += delegate { Details(!Find<TextBox>("Diagnostic").IsVisible); };
        AutomationProperties.SetName(Find<TextBox>("Diagnostic"), T("diagnostics"));
    }

    static string Size(long n)
    {
        return n >= 1073741824 ? (n / 1073741824.0).ToString("0.0") + " GB" : Math.Ceiling(n / 1048576.0) + " MB";
    }

    void CommitPath()
    {
        try
        {
            PathBox.Text = engine.Edit(PathBox.Text, folderName);
            var name = Path.GetFileName(PathBox.Text);
            if (!string.IsNullOrWhiteSpace(name)) folderName = name;
            long bytes;
            Label("Space").Text = InstallEngine.FreeSpace(PathBox.Text, out bytes) ? T("free") + Size(bytes) : "";
        }
        catch (Exception e)
        {
            if (!(e is ArgumentException || e is IOException || e is NotSupportedException)) throw;
            Label("Space").Text = "";
        }
    }

    sealed class Owner : Forms.IWin32Window
    {
        public IntPtr Handle { get; set; }
    }

    void Browse()
    {
        using (var picker = new Forms.FolderBrowserDialog())
        {
            picker.Description = T("browseDesc");
            if (Directory.Exists(PathBox.Text)) picker.SelectedPath = PathBox.Text;
            var owner = new Owner { Handle = new WindowInteropHelper(View).Handle };
            if (picker.ShowDialog(owner) != Forms.DialogResult.OK) return;
            PathBox.Text = engine.Browse(picker.SelectedPath, folderName);
            CommitPath();
            PathBox.Focus();
            PathBox.Select(PathBox.Text.LastIndexOf('\\') + 1, folderName.Length);
        }
    }

    static void Transition<T>(T target, DependencyProperty property, double value, bool animate)
        where T : DependencyObject, IAnimatable
    {
        double from = (double)target.GetValue(property);
        target.BeginAnimation(property, null);
        target.SetValue(property, value);
        if (animate) target.BeginAnimation(property, new DoubleAnimation(from, value, TimeSpan.FromMilliseconds(150)));
    }

    void Expand(bool open, bool animate = true)
    {
        expanded = open;
        ((RotateTransform)View.FindName("Chevron")).Angle = open ? 90 : 0;
        Show("Options", open);
        var box = Find<Canvas>("BrandBox");
        var transform = (ScaleTransform)Find<StackPanel>("Brand").RenderTransform;
        animate = animate && View.IsVisible && SystemParameters.ClientAreaAnimation;
        Transition(box, FrameworkElement.HeightProperty, open ? 50 : 108, animate);
        Transition(transform, ScaleTransform.ScaleXProperty, open ? .55 : 1, animate);
        Transition(transform, ScaleTransform.ScaleYProperty, open ? .55 : 1, animate);
        Transition(Label("Version"), UIElement.OpacityProperty, open ? 0 : 1, animate);
        Find<StackPanel>("Ready").Margin = new Thickness(0, open ? 12 : 20, 0, 0);
    }

    void Escape(object sender, KeyEventArgs e)
    {
        if (e.Key != Key.Escape) return;
        e.Handled = true;
        var tip = (ToolTip)Button("Help").ToolTip;
        if (tip.IsOpen) tip.IsOpen = false;
        else if (Button("Back").IsVisible) Policy(false);
        else if (Find<TextBox>("Diagnostic").IsVisible) Details(false);
        else if (expanded) { Expand(false); Button("Toggle").Focus(); }
        else if (!busy) View.Close();
    }

    Paragraph AddParagraph(FlowDocument document, string text, bool heading = false)
    {
        var block = new Paragraph(new Run(text)) {
            Margin = new Thickness(0, heading && document.Blocks.Count > 0 ? 9 : 0, 0, heading ? 4 : 7),
            LineHeight = 22, FontSize = heading ? 14 : 13,
            Foreground = heading ? (Brush)View.Resources["Accent"] : View.Foreground,
            FontWeight = heading ? FontWeights.SemiBold : FontWeights.Normal
        };
        document.Blocks.Add(block);
        return block;
    }

    void Policy(bool open)
    {
        Show("Center", !open);
        Show("Back", open);
        Show("Privacy", open);
        Button("Install").IsDefault = !open;
        if (!open) { Button("Notice").Focus(); return; }
        var field = Find<RichTextBox>("Policy");
        var document = new FlowDocument {
            TextAlignment = TextAlignment.Left,
            FontFamily = View.FontFamily
        };
        var location = AddParagraph(document, T("location"), true);
        location.Inlines.Add(new Run("    " + PathBox.Text) {
            Foreground = View.Foreground, FontWeight = FontWeights.Normal, FontSize = 13
        });
        AddParagraph(document, T("policyLocationBody"));
        AddParagraph(document, T("policyHeading"), true);
        using (var reader = new StreamReader(Resource("Privacy.md")))
        {
            string[] translations = Regex.Split(reader.ReadToEnd(), @"(?m)^## English\s*$");
            var policy = (lang == 0 || lang == 1) ? Regex.Replace(translations[0], @"^#[^\n]*", "") : translations[1];
            foreach (var raw in Regex.Replace(policy, @"\[(.*?)\]\((.*?)\)", "$1 ($2)").Split('\n'))
            {
                var line = raw.Trim();
                if (line == "" || line.StartsWith("| 操作 |") || line.StartsWith("| --- |")) continue;
                var row = Regex.Match(line, @"^\| (.*?) \| (.*?) \|$");
                if (row.Success)
                {
                    AddParagraph(document, row.Groups[1].Value, true);
                    AddParagraph(document, row.Groups[2].Value);
                }
                else if (line.StartsWith("## ")) AddParagraph(document, line.Substring(3), true);
                else AddParagraph(document, line);
            }
        }
        field.Document = document;
        field.ScrollToHome();
        field.Focus();
    }

    internal void Screen(string page)
    {
        busy = page == "Busy";
        Button("Dismiss").IsEnabled = !busy;
        Show("Center", page != "Failed");
        foreach (var id in new[] { "Ready", "Busy", "Done", "Failed" }) Show(id, id == page);
        foreach (var id in new[] { "Install", "Launch", "Retry" })
            Button(id).IsDefault = (id == "Install" && page == "Ready") || (id == "Launch" && page == "Done") || (id == "Retry" && page == "Failed");
    }

    internal void Progress(int value)
    {
        var progress = Find<ProgressBar>("Progress");
        progress.IsIndeterminate = value == 0 || value == 100;
        progress.Value = value;
        Label("Stage").Text = value == 100 ? T("stageFinishing") :
            value == 0 ? T("stagePreparing") : T("stageCopying");
        Label("Percent").Text = progress.IsIndeterminate ? "" : value + "%";
        AutomationProperties.SetName(progress, Label("Stage").Text);
    }

    void Details(bool open)
    {
        Show("Diagnostic", open);
        Button("Details").Content = T("details") + (open ? "  ⌄" : "  ›");
    }

    internal void Result(int code, string detail)
    {
        // Only clicking Launch may return the shell's launch request (10).
        exitCode = code == 10 ? 2 : code;
        if (code == 0)
        {
            Screen("Done");
            string link = engine.Brand + ".lnk";
            var locations = new List<string>();
            if (File.Exists(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), link)))
                locations.Add(T("desktop"));
            if (File.Exists(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), link)))
                locations.Add(T("startMenu"));
            Label("Links").Text = locations.Count == 0 ? "" : T("shortcuts") + string.Join(" · ", locations);
            Button("Launch").Focus();
            return;
        }
        Screen("Failed");
        string reason;
        switch (code)
        {
            case InstallEngine.Occupied: reason = T("errOccupied"); break;
            case InstallEngine.InvalidPath: reason = T("errInvalidPath"); break;
            case InstallEngine.NoSpace: reason = T("errNoSpace"); break;
            case InstallEngine.Running: reason = T("errRunning"); break;
            case InstallEngine.Denied: reason = T("errDenied"); break;
            default: reason = T("errDefault"); break;
        }
        Label("Reason").Text = reason;
        Find<TextBox>("Diagnostic").Text = "Setup · " + code + "\n" + PathBox.Text + "\n" + detail;
        Details(false);
        Button("Retry").Focus();
    }

    async void Install()
    {
        if (busy) return;
        CommitPath();
        string path = PathBox.Text;
        bool shortcut = Shortcut.IsChecked == true;
        Expand(false, false);
        Screen("Busy");
        Progress(0);
        var progress = new Progress<int>(value => { if (busy) Progress(value); });
        try
        {
            int code = await Task.Run(() => engine.Install(path, shortcut, ((IProgress<int>)progress).Report));
            Result(code, "");
        }
        catch (Exception error) { Result(2, error.GetBaseException().Message); }
    }
}

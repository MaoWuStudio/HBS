// SPDX-License-Identifier: MPL-2.0
// A private stdin/stdout child of the managed Office script. The engine has a
// versioned C++ ABI. Compile against exactly the header paired with the runtime.
#define NOMINMAX
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <COKit.hxx>
#include <cstdio>
#include <filesystem>
#include <iostream>
#include <memory>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include "operations.hxx"

namespace {
using Hook = COKit* (*)(const char*, const char*);
using Document = std::unique_ptr<COKitDocument>;

std::string quote(std::string_view value) {
    std::string text = "\"";
    for (unsigned char c : value) {
        if (c == '"' || c == '\\') text += '\\';
        if (c < 32) {
            static constexpr char hex[] = "0123456789abcdef";
            text += "\\u00";
            text += hex[c >> 4];
            text += hex[c & 15];
        } else {
            text += c;
        }
    }
    return text + '"';
}

std::string utf8(const std::filesystem::path& path) {
    const auto bytes = path.u8string();
    return std::string(bytes.begin(), bytes.end());
}

struct FontEvents {
    std::mutex mutex;
    std::string missing;
    static void capture(COKitCallbackType type, const char* payload, void* self) {
        if (type == COKitCallbackType::FONTS_MISSING && payload) {
            auto& events = *static_cast<FontEvents*>(self);
            const std::lock_guard lock(events.mutex);
            events.missing = payload;
        }
    }
};

// Keep engine/CRT diagnostics off the framed binary response stream.
void reply(FILE* out, const char* type, std::string_view payload) {
    if (std::fprintf(out, "%s %zu\n", type, payload.size()) < 0 ||
        std::fwrite(payload.data(), 1, payload.size(), out) != payload.size() ||
        std::fflush(out) != 0) {
        std::exit(1);
    }
}

void localFile(std::string_view url) {
    if (!url.starts_with("file:///") || url.starts_with("file:////"))
        throw std::invalid_argument("Expected a local working copy.");
}

void paint(COKitDocument& document, const std::string& args, FILE* out) {
    int part, x, y, width, height, columns, rows;
    std::istringstream input(args);
    if (!(input >> part >> x >> y >> width >> height >> columns >> rows) ||
        part < 0 || part >= document.getParts() || x < 0 || y < 0 ||
        width <= 0 || height <= 0 || columns <= 0 || rows <= 0 ||
        x > INT_MAX - width || y > INT_MAX - height || columns > INT_MAX / 4)
        throw std::invalid_argument("Invalid part or unrepresentable tile geometry.");
    std::vector<unsigned char> pixels(size_t(columns) * rows * 4);
    const auto id = document.getPartId(part, 0);
    if (id.empty()) throw std::invalid_argument("No such document part.");
    if (document.getDocumentType() == COKitDocumentType::TEXT) {
        document.paintTile(pixels, columns, rows, x, y, width, height);
    } else {
        document.paintPartTile(pixels, id.c_str(), 0, columns, rows, x, y, width, height, true);
    }
    const bool rgba = document.getTileMode() == COKitTileMode::RGBA;
    reply(out, rgba ? "rgba" : "bgra", {reinterpret_cast<char*>(pixels.data()), pixels.size()});
}

void serve(COKit& kit, FILE* out) {
    FontEvents events;
    Document doc;
    reply(out, "json", kitIdentity);
    std::string line;
    while (std::getline(std::cin, line)) {
        const auto sep = line.find('\t');
        const std::string op = line.substr(0, sep);
        const std::string arg = sep == std::string::npos ? "" : line.substr(sep + 1);
        try {
            if (op == "quit") break;
            if (op == "open") {
                localFile(arg);
                doc.reset();
                events.missing.clear();
                doc.reset(kit.documentLoadWithOptions(arg.c_str(), nullptr));
                if (!doc) throw std::runtime_error("Load failed: " + kit.getError());
                doc->initializeForRendering(R"({".uno:SpellOnline":{"type":"boolean","value":"false"}})");
                doc->registerCallback(FontEvents::capture, &events);
                reply(out, "json", std::to_string(static_cast<int>(doc->getDocumentType())));
            } else if (op == "close") {
                doc.reset();
                reply(out, "json", "true");
            } else if (!doc) {
                throw std::runtime_error("No document loaded.");
            } else if (op == "info") {
                const auto size = doc->getDocumentSize();
                const auto rects = doc->getDocumentType() == COKitDocumentType::TEXT
                    ? doc->getWriterPageRectangles() : std::string();
                const int parts = doc->getParts();
                const std::lock_guard lock(events.mutex);
                reply(out, "json", "{\"width\":" + std::to_string(size.nWidth)
                      + ",\"height\":" + std::to_string(size.nHeight)
                      + ",\"parts\":" + std::to_string(parts)
                      + ",\"pages\":" + quote(rects) + ",\"fonts\":" + quote(events.missing) + "}");
            } else if (op == "query") {
                // Only the fixed, compiled operations run. Request strings (including
                // cell contents and sheet names) are data, never JavaScript source.
                const auto script = std::string(kitOperations) + "(JSON.parse(" + quote(arg) + "))";
                auto result = kit.executeScript(script, "hbs-office", 1,
                    [](void*, std::string_view, std::string_view) {}, nullptr, nullptr, nullptr);
                if (result.oError) throw std::runtime_error(*result.oError);
                reply(out, "json", result.oResult.value_or("null"));
            } else if (op == "paint") {
                paint(*doc, arg, out);
            } else if (op == "grid") {
                const int part = std::stoi(arg);
                if (doc->getDocumentType() != COKitDocumentType::SPREADSHEET ||
                    part < 0 || part >= doc->getParts())
                    throw std::invalid_argument("Invalid worksheet.");
                const auto id = doc->getPartId(part, 0);
                doc->setPart(id.c_str());
                if (doc->getPart() != id)
                    throw std::runtime_error("The requested sheet is not active in Calc.");
                reply(out, "json", doc->getCommandValues(".uno:SheetGeometryData?columns&rows&sizes&hidden&filtered"));
            } else if (op == "docx" || op == "docm" || op == "xlsx" || op == "ods" || op == "pdf") {
                localFile(arg);
                if (!doc->saveAs(arg.c_str(), op.c_str(), nullptr))
                    throw std::runtime_error("Export failed: " + kit.getError());
                reply(out, "json", "true");
            } else {
                throw std::invalid_argument("Unknown Office operation.");
            }
        } catch (const std::exception& error) {
            reply(out, "error", error.what());
        }
    }
}
} // namespace

int wmain(int argc, wchar_t** argv) {
    if (argc != 3) return 2;
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    FILE* out = _fdopen(_dup(_fileno(stdout)), "wb");
    if (!out || _dup2(_fileno(stderr), _fileno(stdout)) != 0) return 3;
    try {
        if (std::string(kitIdentity) != "{\"protocol\":1,\"lock\":" + quote(utf8(argv[2])) + "}")
            throw std::runtime_error("Incompatible Office engine revision.");
        const auto program = std::filesystem::absolute(argv[1]);
        if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_USER_DIRS)
            || !AddDllDirectory(program.c_str()))
            throw std::runtime_error("Cannot initialize Office library search.");
        const auto library = LoadLibraryExW((program / L"mergedlo.dll").c_str(), nullptr,
                                             LOAD_LIBRARY_SEARCH_DEFAULT_DIRS | LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR);
        if (!library) throw std::runtime_error("Cannot load the managed Office engine.");
        auto hook = reinterpret_cast<Hook>(GetProcAddress(library, "cokit_hook_2"));
        if (!hook) throw std::runtime_error("Missing COKit entry point.");
        std::unique_ptr<COKit> kit(hook((utf8(program) + "\\").c_str(), nullptr));
        if (!kit) throw std::runtime_error("COKit startup failed.");
        serve(*kit, out);
        return 0;
    } catch (const std::exception& error) {
        reply(out, "error", error.what());
        return 1;
    }
}

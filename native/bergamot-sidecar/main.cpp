// SPDX-License-Identifier: MPL-2.0
#include "translator/service.h"
#include <nlohmann/json.hpp>
#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <thread>

using Json = nlohmann::json;
namespace bg = marian::bergamot;
using Model = std::shared_ptr<bg::TranslationModel>;

struct Event {
  enum Kind { command, completion, eof } kind;
  std::string value;
  int64_t id = 0;
  size_t index = 0;
};

struct Inbox {
  std::mutex mutex;
  std::condition_variable ready;
  std::deque<Event> events;

  void push(Event event) {
    { std::lock_guard lock(mutex); events.emplace_back(std::move(event)); }
    ready.notify_one();
  }
};

static bg::AlignedMemory readAligned(const std::string& path, size_t alignment) {
  std::ifstream file(std::filesystem::u8path(path), std::ios::ate | std::ios::binary);
  if (!file || file.tellg() <= 0) throw std::runtime_error("Cannot open model file: " + path);
  bg::AlignedMemory memory(static_cast<size_t>(file.tellg()), alignment);
  file.seekg(0);
  if (!file.read(memory.begin(), memory.size())) throw std::runtime_error("Incomplete model file: " + path);
  return memory;
}

static Model loadModel(const Json& files, size_t workers) {
  std::string filename = files.at("model");
  std::string config = "beam-size: 1\nnormalize: 1.0\nword-penalty: 0\nmax-length-break: 128\n"
      "mini-batch-words: 1024\nworkspace: 128\nmax-length-factor: 2.0\nskip-cost: true\n"
      "cpu-threads: 0\nquiet: true\nquiet-translation: true\nalignment: soft\ngemm-precision: ";
  config += filename.find("intgemm8.bin") != std::string::npos ? "int8shiftAll" : "int8shiftAlphaAll";
  auto options = bg::parseOptionsFromString(config, false);
  auto vocabs = files.contains("vocab")
      ? std::vector<std::string>(2, files.at("vocab").get<std::string>())
      : std::vector<std::string>{files.at("srcvocab"), files.at("trgvocab")};
  options->set("vocabs", vocabs);
  options->set("models", std::vector<std::string>{filename});
  bg::MemoryBundle memory;
  memory.models.emplace_back(readAligned(filename, 256));
  if (files.contains("lex")) memory.shortlist = readAligned(files.at("lex"), 64);
  for (const char* key : {"vocab", "srcvocab", "trgvocab"})
    if (files.contains(key)) memory.vocabs.emplace_back(std::make_shared<bg::AlignedMemory>(readAligned(files.at(key), 64)));
  if (memory.vocabs.size() == 1 && files.contains("vocab")) memory.vocabs.push_back(memory.vocabs.front());
  if (memory.vocabs.size() != 2) throw std::runtime_error("Expected source and target vocabularies");
  return std::make_shared<bg::TranslationModel>(options, std::move(memory), workers);
}

struct Batch {
  std::vector<Model> models;
  Json items;
  std::vector<std::string> texts;
  size_t next = 0;
  size_t finished = 0;
};

class Server {
  std::shared_ptr<Inbox> inbox = std::make_shared<Inbox>();
  const size_t workers = std::clamp(std::thread::hardware_concurrency() / 2, 2u, 6u);
  std::unordered_map<std::string, Model> models;
  std::map<int64_t, Batch> batches;
  size_t outstanding = 0;
  bg::AsyncService service;
  static void reply(const Json& message) { std::cout << message.dump() << '\n' << std::flush; }

  void dispatch(int64_t id, Batch& batch) {
    // Only a small window enters Marian. Cancellation discards queued items
    // immediately and lets already-running kernels finish with their own leases.
    while (batch.next < batch.texts.size() && batch.next - batch.finished < workers * 2) {
      size_t index = batch.next++;
      const auto& item = batch.items.at(index);
      std::string text = item.at("text");
      bg::ResponseOptions options;
      options.HTML = item.at("isHtml").get<bool>();
      options.alignment = options.HTML && (item.value("alignment", true) || text.find('<') != std::string::npos);
      auto done = [queue=inbox, id, index, lease=batch.models](bg::Response&& result) {
        queue->push({Event::completion, result.getTranslatedText(), id, index});
      };
      if (text.empty()) inbox->push({Event::completion, "", id, index});
      else if (batch.models.size() == 1) service.translate(batch.models.front(), std::move(text), done, options);
      else service.pivot(batch.models.front(), batch.models.back(), std::move(text), done, options);
      ++outstanding;
    }
  }

  void command(const Json& request) {
    auto id = request.at("id").get<int64_t>();
    auto type = request.at("type").get<std::string>();
    if (type == "cancel") {
      auto target = request.at("requestId").get<int64_t>();
      if (batches.erase(target)) reply({{"id",target},{"ok",false},{"error","cancelled"}});
    } else if (type == "evict") {
      for (const std::string model : request.at("modelIds")) models.erase(model);
    } else if (type == "load" || type == "translate") {
      Batch batch;
      for (const auto& spec : request.at("models")) {
        auto key = spec.at("id").get<std::string>();
        if (!models.count(key)) models.emplace(key, loadModel(spec.at("files"), workers));
        batch.models.push_back(models.at(key));
      }
      if (batch.models.empty() || batch.models.size() > 2) throw std::runtime_error("Expected a direct or pivot route");
      if (type == "translate") {
        batch.items = request.at("items");
        if (!batch.items.is_array()) throw std::runtime_error("Expected items");
        batch.texts.resize(batch.items.size());
        if (!batch.texts.empty()) {
          auto result = batches.emplace(id, std::move(batch));
          if (!result.second) throw std::runtime_error("Duplicate request ID");
          dispatch(id, result.first->second);
          return;
        }
      }
    } else throw std::runtime_error("Unknown operation");
    reply({{"id",id},{"ok",true},{"texts", Json::array()}});
  }

 public:
  Server() : service({workers, 0, {}}) {}
  void run(std::chrono::milliseconds idle) {
    std::thread([queue=inbox] {
      std::string line;
      while (std::getline(std::cin, line)) queue->push({Event::command, std::move(line)});
      queue->push({Event::eof, {}});
    }).detach();
    bool closed = false;
    while (!closed || outstanding) {
      Event event;
      {
        std::unique_lock lock(inbox->mutex);
        auto hasEvent = [&] { return !inbox->events.empty(); };
        if (outstanding) inbox->ready.wait(lock, hasEvent);
        else if (!inbox->ready.wait_for(lock, idle, hasEvent)) return;
        event = std::move(inbox->events.front());
        inbox->events.pop_front();
      }
      if (event.kind == Event::eof) { closed = true; continue; }
      int64_t id = event.id;
      try {
        if (event.kind == Event::command) {
          auto request = Json::parse(event.value);
          id = request.at("id").get<int64_t>();
          command(request);
        } else {
          --outstanding;
          auto it = batches.find(id);
          if (it == batches.end()) continue;
          Batch& batch = it->second;
          batch.texts[event.index] = std::move(event.value);
          if (++batch.finished == batch.texts.size()) {
            reply({{"id",id},{"ok",true},{"texts",batch.texts}});
            batches.erase(it);
          } else dispatch(id, batch);
        }
      } catch (const std::exception& error) {
        batches.erase(id);
        reply({{"id",id},{"ok",false},{"error",error.what()}});
      }
    }
  }
};

int main(int argc, char** argv) {
  if (argc == 2 && std::string(argv[1]) == "--contract-version") {
    std::cout << R"({"schemaVersion":1,"bundleVersion":"1.0.0"})" << '\n';
    return 0;
  }
  auto idle = std::chrono::milliseconds(std::chrono::minutes(5));
  if (argc == 3 && std::string(argv[1]) == "--idle-ms") idle = std::chrono::milliseconds(std::stoll(argv[2]));
  { Server server; server.run(idle); }
  // The input reader can still be blocked in the CRT on an open, idle pipe.
  // Inference workers have joined and protocol replies are already flushed.
  std::_Exit(EXIT_SUCCESS);
}

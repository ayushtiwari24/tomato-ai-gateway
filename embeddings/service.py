"""Internal-only CPU embedding service. No request bodies are logged."""
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from fastembed import TextEmbedding

model = TextEmbedding(model_name="sentence-transformers/all-MiniLM-L6-v2",
                      cache_dir="/srv/models", threads=2)

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if self.path != "/embed" or not 0 < size <= 8192:
                return self.send_error(400)
            text = json.loads(self.rfile.read(size))["text"]
            if not isinstance(text, str) or not 0 < len(text) <= 512:
                return self.send_error(400)
            vector = next(model.embed([text])).tolist()
            data = json.dumps(vector).encode()
        except Exception:
            return self.send_error(400)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

if __name__ == "__main__":
    HTTPServer(("0.0.0.0", 8090), Handler).serve_forever()

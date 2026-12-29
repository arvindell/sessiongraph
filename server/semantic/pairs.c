// macOS worker helper. Receive normalized float vectors on stdin and emit
// candidate indices in row order. The worker recomputes final scores in JS.
#include <Accelerate/Accelerate.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
  if (argc != 4) return 1;
  const int count = atoi(argv[1]), dimensions = atoi(argv[2]), tile = 128;
  const float minimum = strtof(argv[3], NULL);
  if (count < 1 || count > 100000 || dimensions < 1 || dimensions > 2048) return 1;
  const size_t length = (size_t)count * dimensions;
  float *vectors = malloc(sizeof(float) * length);
  float *scores = malloc(sizeof(float) * count * tile);
  if (!vectors || !scores || fread(vectors, sizeof(float), length, stdin) != length) return 2;
  for (int base = 0; base < count; base += tile) {
    const int width = count - base, rows = width < tile ? width : tile;
    const float *start = vectors + base * dimensions;
    cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, rows, width, dimensions,
                1.f, start, dimensions, start, dimensions, 0.f, scores, width);
    for (int i = 0; i < rows; i++) {
      for (int j = i + 1; j < width; j++) {
        if (scores[i * width + j] < minimum) continue;
        uint32_t pair[2] = {base + i, base + j};
        if (fwrite(pair, sizeof(uint32_t), 2, stdout) != 2) return 3;
      }
    }
  }
  free(scores);
  free(vectors);
  return fflush(stdout) != 0;
}

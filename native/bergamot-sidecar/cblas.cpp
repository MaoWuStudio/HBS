// SPDX-License-Identifier: MPL-2.0
#include "cblas.h"
#include <algorithm>
#if defined(_M_ARM64) || defined(__aarch64__)
#include "marian-fork/src/3rd_party/simd_utils/sse2neon.h"
#else
#include <xmmintrin.h>
#endif

// Attention matrices are row-major. Vectorize across columns for K*V and
// across the reduction dimension for Q*K^T. Each inference lane owns its C.
extern "C" void cblas_sgemm(CBLAS_ORDER order, CBLAS_TRANSPOSE ta, CBLAS_TRANSPOSE tb,
                            int m, int n, int k, float alpha, const float* a, int lda,
                            const float* b, int ldb, float beta, float* c, int ldc) {
  if (order == CblasColMajor) {
    cblas_sgemm(CblasRowMajor, tb, ta, n, m, k, alpha, b, ldb, a, lda, beta, c, ldc);
    return;
  }
  for (int i = 0; i < m; ++i) {
    auto out = c + i * ldc;
    if (beta == 0) std::fill_n(out, n, 0.f);
    else if (beta != 1) for (int j = 0; j < n; ++j) out[j] *= beta;
    if (alpha == 0) continue;
    if (tb == CblasNoTrans) {
      for (int l = 0; l < k; ++l) {
        float weight = alpha * (ta == CblasNoTrans ? a[i * lda + l] : a[l * lda + i]);
        const float* row = b + l * ldb;
        auto scale = _mm_set1_ps(weight);
        int j = 0;
        for (; j + 4 <= n; j += 4)
          _mm_storeu_ps(out+j, _mm_add_ps(_mm_loadu_ps(out+j), _mm_mul_ps(scale, _mm_loadu_ps(row+j))));
        for (; j < n; ++j) out[j] += weight * row[j];
      }
    } else {
      for (int j = 0; j < n; ++j) {
        int l = 0;
        float sum = 0;
        if (ta == CblasNoTrans) {
          auto acc = _mm_setzero_ps();
          for (; l + 4 <= k; l += 4)
            acc = _mm_add_ps(acc, _mm_mul_ps(_mm_loadu_ps(a+i*lda+l), _mm_loadu_ps(b+j*ldb+l)));
          float lane[4]; _mm_storeu_ps(lane, acc);
          sum = lane[0] + lane[1] + lane[2] + lane[3];
        }
        for (; l < k; ++l) sum += (ta == CblasNoTrans ? a[i*lda+l] : a[l*lda+i]) * b[j*ldb+l];
        out[j] += alpha * sum;
      }
    }
  }
}

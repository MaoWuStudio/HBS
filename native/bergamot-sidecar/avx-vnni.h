// SPDX-License-Identifier: MPL-2.0
// Included inside intgemm::AVX2. AVX-VNNI uses the same packed weight layout.
bool HasAVXVNNI();

struct ShiftDispatch {
  template<class Callback>
  static void Multiply8Shift(const uint8_t* a, const int8_t* b, Index rows, Index width, Index cols, Callback cb) {
#if defined(__clang__) || (defined(_MSC_VER) && _MSC_VER >= 1930)
    if (HasAVXVNNI()) MultiplyVNNI(a, b, rows, width, cols, cb);
    else Kernels8::Multiply8Shift(a, b, rows, width, cols, cb);
#else
    Kernels8::Multiply8Shift(a, b, rows, width, cols, cb);
#endif
  }

#if defined(__clang__) || (defined(_MSC_VER) && _MSC_VER >= 1930)
  template<class Callback>
#ifdef __clang__
  __attribute__((target("avx2,avxvnni")))
#endif
  static void MultiplyVNNI(const uint8_t* a, const int8_t* b, Index rows, Index width, Index cols, Callback cb) {
    callbacks::CallbackImpl<CPUType::AVX2, Callback> callback(cb);
    const Index stride = width / 32;
    for (Index col = 0; col < cols; col += 8) {
      for (Index row = 0; row < rows; ++row) {
        __m256i sums[8] = {};
        const auto lhs = reinterpret_cast<const __m256i*>(a + row * width);
        const auto rhs = reinterpret_cast<const __m256i*>(b) + stride * col;
        for (Index k = 0; k < stride; ++k)
          for (int j = 0; j < 8; ++j)
            sums[j] = _mm256_dpbusd_avx_epi32(sums[j], lhs[k], rhs[k * 8 + j]);
        auto low = Pack0123(sums[0], sums[1], sums[2], sums[3]);
        auto high = Pack0123(sums[4], sums[5], sums[6], sums[7]);
        RunCallback(callback, PermuteSummer(low, high), row, col, rows, cols);
      }
    }
  }
#endif
};

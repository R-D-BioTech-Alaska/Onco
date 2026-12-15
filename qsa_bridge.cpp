#include <qubit/c_api.h>

#include <cmath>
#include <cstdint>
#include <iomanip>
#include <iostream>
#include <limits>
#include <string>

int main(int argc, char** argv) {
    if (argc != 5) {
        std::cerr << "usage: onco_qsa_cli qubits marked_count unmarked_count iterations";
        return 2;
    }

    try {
        const auto qubits = static_cast<std::size_t>(std::stoull(argv[1]));
        const auto marked = static_cast<std::uint64_t>(std::stoull(argv[2]));
        const auto unmarked = static_cast<std::uint64_t>(std::stoull(argv[3]));
        const auto iterations = static_cast<std::size_t>(std::stoull(argv[4]));

        if (qubits == 0 || qubits > 24 || marked == 0 || unmarked == 0 ||
            iterations > 100000 || marked + unmarked != (std::uint64_t{1} << qubits)) {
            std::cerr << "invalid bounded symmetry-state arguments";
            return 2;
        }

        const std::uint64_t class_counts[2] = {marked, unmarked};
        qstate_symmetry_handle state =
            qstate_symmetry_create_count_only(qubits, class_counts, 2);
        if (!state) {
            const char* error = qstate_last_error();
            std::cerr << (error ? error : "QSA symmetry-state creation failed");
            return 3;
        }

        constexpr double pi = 3.141592653589793238462643383279502884;
        for (std::size_t i = 0; i < iterations; ++i) {
            if (qstate_symmetry_apply_class_phase(state, 0, pi) != 0) {
                const char* error = qstate_last_error();
                std::cerr << (error ? error : "QSA phase operation failed");
                qstate_symmetry_destroy(state);
                return 4;
            }
            if (qstate_symmetry_apply_reflection(state) != 0) {
                const char* error = qstate_last_error();
                std::cerr << (error ? error : "QSA reflection operation failed");
                qstate_symmetry_destroy(state);
                return 5;
            }
        }

        double probability = 0.0;
        if (qstate_symmetry_class_probability(state, 0, &probability) != 0) {
            const char* error = qstate_last_error();
            std::cerr << (error ? error : "QSA probability readout failed");
            qstate_symmetry_destroy(state);
            return 6;
        }
        qstate_symmetry_destroy(state);

        if (!std::isfinite(probability) || probability < 0.0 || probability > 1.0 + 1e-12) {
            std::cerr << "QSA returned an invalid probability";
            return 7;
        }

        std::cout << std::setprecision(17) << probability;
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what();
        return 8;
    }
}

// =============================================================================
// src/engine/human/human-elo-params.js — Bundled M4.1 Continuous Elo Weights
// =============================================================================
// Auto-packaged cleanly from chessio-human-mode-lab/model/continuous_elo_params.json
// Source bytes: 14310 | Version: phase2-cont-elo-v1
// =============================================================================
(function (global) {
  'use strict';
  const ns = (global.__chessio = global.__chessio || { modules: {} });
  const PARAMS = {
  "version": "phase2-cont-elo-v1",
  "calibratedOn": "2025-08 game-disjoint Train (471 games / 2672 pos) + Val (203 games / 1142 pos)",
  "seed": 20261226,
  "regularizationLam0": 0.5,
  "ratingRange": {
    "min": 400,
    "max": 2400,
    "default": 1200
  },
  "featureNames": [
    "sf_top1",
    "sf_rank_recip",
    "in_engine",
    "loss_sf_lin",
    "loss_sf_log",
    "loss_js_lin",
    "loss_js_log",
    "endgame_loss_int",
    "sharp_top1_int",
    "nonobvious_top1_int",
    "dest_hang_log",
    "ally_hang_log",
    "ignored_pre_hang",
    "allows_mate_in_1",
    "delivers_mate",
    "is_clean_capture",
    "is_losing_capture",
    "is_check",
    "is_castling",
    "is_queen_trade",
    "is_development",
    "is_center",
    "is_pawn_push",
    "is_double_attack",
    "is_endgame_king_adv",
    "saved_hanging",
    "js_plausibility"
  ],
  "weights": {
    "sf_top1": [
      -0.16321,
      -0.15546,
      0.00385
    ],
    "sf_rank_recip": [
      0.61849,
      0.7112,
      0.18062
    ],
    "in_engine": [
      0.77806,
      1.34802,
      0.07994
    ],
    "loss_sf_lin": [
      -0.0392,
      0.51506,
      -0.39962
    ],
    "loss_sf_log": [
      -0.31757,
      -0.12139,
      -0.59284
    ],
    "loss_js_lin": [
      0.32465,
      0.02864,
      -0.06512
    ],
    "loss_js_log": [
      -0.4857,
      -0.37703,
      -0.17781
    ],
    "endgame_loss_int": [
      0.09621,
      0.08647,
      -0.18982
    ],
    "sharp_top1_int": [
      0.35011,
      -0.34001,
      -0.25306
    ],
    "nonobvious_top1_int": [
      0.00799,
      -0.03117,
      -0.09586
    ],
    "dest_hang_log": [
      -0.01657,
      0.5475,
      -0.46482
    ],
    "ally_hang_log": [
      0.59431,
      -0.59706,
      -0.35759
    ],
    "ignored_pre_hang": [
      -0.60997,
      0.22455,
      0.20287
    ],
    "allows_mate_in_1": [
      1.87649,
      0.98605,
      0.4535
    ],
    "delivers_mate": [
      -0.57491,
      -0.47714,
      -0.11512
    ],
    "is_clean_capture": [
      2.18742,
      -0.61103,
      -0.10496
    ],
    "is_losing_capture": [
      -0.30836,
      -0.02173,
      0.17729
    ],
    "is_check": [
      1.01064,
      -0.15386,
      -0.17692
    ],
    "is_castling": [
      1.5963,
      0.28257,
      0.06378
    ],
    "is_queen_trade": [
      1.20465,
      -0.5358,
      -0.35482
    ],
    "is_development": [
      0.07626,
      1.05631,
      0.0131
    ],
    "is_center": [
      0.55414,
      0.02045,
      -0.32264
    ],
    "is_pawn_push": [
      0.06617,
      -0.02888,
      0.53582
    ],
    "is_double_attack": [
      0.54435,
      -0.26835,
      0.01955
    ],
    "is_endgame_king_adv": [
      0.41233,
      -0.32171,
      -0.04005
    ],
    "saved_hanging": [
      -0.06059,
      0.83044,
      -0.0865
    ],
    "js_plausibility": [
      0.72028,
      0.53419,
      -0.19032
    ]
  },
  "logitTempPoly": [
    0.9624,
    0.0002,
    0.0
  ],
  "slipParams": {
    "baseRatePoly": [
      0.025,
      -0.0208,
      0.0
    ],
    "endgameBoost": 0.0208,
    "tacticalBoost": 0.0115,
    "clockLowBoost": 0.025,
    "slipMinLoss": 90,
    "slipMaxLoss": 950
  },
  "boundaryUncertainty": {
    "sparseLowUpper": 599,
    "sparseHighLower": 2300,
    "note": "Ratings <600 and >=2300 Lichess Elo carry wider bootstrap variance; Lichess ratings are NOT equivalent to FIDE ratings."
  },
  "valMetrics": {
    "nll": 2.0515,
    "brier": 0.752,
    "top1ProbPct": 25.37,
    "mode1Pct": 38.44,
    "mode3Pct": 67.08,
    "mode5Pct": 78.37,
    "simCap1000": 62.35,
    "simBlun200Pct": 8.37,
    "byBand": {
      "400-799": {
        "n": 143,
        "nll": 2.3591,
        "brier": 0.8184,
        "top1ProbPct": 19.83,
        "mode1Pct": 30.07,
        "simCap1000": 104.3,
        "humCap1000": 123.5,
        "simBlun200Pct": 13.89,
        "humBlun200Pct": 15.38
      },
      "800-1199": {
        "n": 195,
        "nll": 2.1407,
        "brier": 0.7635,
        "top1ProbPct": 23.25,
        "mode1Pct": 39.49,
        "simCap1000": 90.2,
        "humCap1000": 83.6,
        "simBlun200Pct": 12.82,
        "humBlun200Pct": 12.82
      },
      "1200-1599": {
        "n": 217,
        "nll": 2.2118,
        "brier": 0.7744,
        "top1ProbPct": 22.19,
        "mode1Pct": 35.94,
        "simCap1000": 68.8,
        "humCap1000": 86.2,
        "simBlun200Pct": 10.38,
        "humBlun200Pct": 11.06
      },
      "1600-1999": {
        "n": 191,
        "nll": 2.0767,
        "brier": 0.7623,
        "top1ProbPct": 24.79,
        "mode1Pct": 34.55,
        "simCap1000": 54.5,
        "humCap1000": 53.5,
        "simBlun200Pct": 7.02,
        "humBlun200Pct": 6.81
      },
      "2000-2399": {
        "n": 236,
        "nll": 1.9031,
        "brier": 0.7477,
        "top1ProbPct": 27.37,
        "mode1Pct": 40.25,
        "simCap1000": 36.2,
        "humCap1000": 59.7,
        "simBlun200Pct": 4.19,
        "humBlun200Pct": 5.51
      },
      "2400+": {
        "n": 160,
        "nll": 1.6388,
        "brier": 0.6421,
        "top1ProbPct": 34.94,
        "mode1Pct": 50.0,
        "simCap1000": 30.0,
        "humCap1000": 32.3,
        "simBlun200Pct": 3.1,
        "humBlun200Pct": 3.12
      }
    }
  },
  "valUnimodalMatrix": {
    "400-799": {
      "600": 2.3658,
      "1000": 2.3729,
      "1400": 2.4332,
      "1800": 2.5519,
      "2200": 2.7441,
      "2400": 2.8729
    },
    "800-1199": {
      "600": 2.2039,
      "1000": 2.1585,
      "1400": 2.1579,
      "1800": 2.2086,
      "2200": 2.3275,
      "2400": 2.4188
    },
    "1200-1599": {
      "600": 2.2921,
      "1000": 2.2278,
      "1400": 2.212,
      "1800": 2.2495,
      "2200": 2.3521,
      "2400": 2.4325
    },
    "1600-1999": {
      "600": 2.3046,
      "1000": 2.1834,
      "1400": 2.1079,
      "1800": 2.0824,
      "2200": 2.1166,
      "2400": 2.1608
    },
    "2000-2399": {
      "600": 2.2367,
      "1000": 2.0908,
      "1400": 1.9804,
      "1800": 1.9121,
      "2200": 1.9008,
      "2400": 1.9208
    },
    "2400+": {
      "600": 2.0986,
      "1000": 1.934,
      "1400": 1.7997,
      "1800": 1.6993,
      "2200": 1.6445,
      "2400": 1.6388
    }
  },
  "bootstrapUncertainty": {
    "400": {
      "loss_sf_lin": {
        "mean": -0.0489,
        "std": 0.171,
        "ci95Lo": -0.3956,
        "ci95Hi": 0.2061
      },
      "loss_sf_log": {
        "mean": -0.2598,
        "std": 0.2691,
        "ci95Lo": -0.7932,
        "ci95Hi": 0.2091
      },
      "dest_hang_log": {
        "mean": -0.0299,
        "std": 0.1242,
        "ci95Lo": -0.2507,
        "ci95Hi": 0.2097
      },
      "in_engine": {
        "mean": 0.8543,
        "std": 0.2238,
        "ci95Lo": 0.5205,
        "ci95Hi": 1.2526
      },
      "sf_top1": {
        "mean": -0.0938,
        "std": 0.285,
        "ci95Lo": -0.6257,
        "ci95Hi": 0.3872
      }
    },
    "600": {
      "loss_sf_lin": {
        "mean": -0.0056,
        "std": 0.1461,
        "ci95Lo": -0.3011,
        "ci95Hi": 0.1971
      },
      "loss_sf_log": {
        "mean": -0.2854,
        "std": 0.2471,
        "ci95Lo": -0.7503,
        "ci95Hi": 0.1773
      },
      "dest_hang_log": {
        "mean": 0.019,
        "std": 0.1103,
        "ci95Lo": -0.1582,
        "ci95Hi": 0.2347
      },
      "in_engine": {
        "mean": 0.9848,
        "std": 0.2055,
        "ci95Lo": 0.664,
        "ci95Hi": 1.3426
      },
      "sf_top1": {
        "mean": -0.1193,
        "std": 0.26,
        "ci95Lo": -0.6068,
        "ci95Hi": 0.3126
      }
    },
    "800": {
      "loss_sf_lin": {
        "mean": 0.0303,
        "std": 0.125,
        "ci95Lo": -0.1813,
        "ci95Hi": 0.2098
      },
      "loss_sf_log": {
        "mean": -0.3237,
        "std": 0.2249,
        "ci95Lo": -0.719,
        "ci95Hi": 0.1331
      },
      "dest_hang_log": {
        "mean": 0.0589,
        "std": 0.0996,
        "ci95Lo": -0.0854,
        "ci95Hi": 0.2444
      },
      "in_engine": {
        "mean": 1.1171,
        "std": 0.1909,
        "ci95Lo": 0.7917,
        "ci95Hi": 1.4388
      },
      "sf_top1": {
        "mean": -0.1443,
        "std": 0.2379,
        "ci95Lo": -0.608,
        "ci95Hi": 0.2409
      }
    },
    "1000": {
      "loss_sf_lin": {
        "mean": 0.0588,
        "std": 0.108,
        "ci95Lo": -0.1041,
        "ci95Hi": 0.2145
      },
      "loss_sf_log": {
        "mean": -0.3749,
        "std": 0.2032,
        "ci95Lo": -0.7064,
        "ci95Hi": 0.0536
      },
      "dest_hang_log": {
        "mean": 0.0899,
        "std": 0.0914,
        "ci95Lo": -0.0498,
        "ci95Hi": 0.2583
      },
      "in_engine": {
        "mean": 1.2513,
        "std": 0.181,
        "ci95Lo": 0.9106,
        "ci95Hi": 1.561
      },
      "sf_top1": {
        "mean": -0.1685,
        "std": 0.2188,
        "ci95Lo": -0.6136,
        "ci95Hi": 0.1719
      }
    },
    "1200": {
      "loss_sf_lin": {
        "mean": 0.0798,
        "std": 0.0955,
        "ci95Lo": -0.0634,
        "ci95Hi": 0.2206
      },
      "loss_sf_log": {
        "mean": -0.4389,
        "std": 0.1834,
        "ci95Lo": -0.717,
        "ci95Hi": -0.0465
      },
      "dest_hang_log": {
        "mean": 0.1119,
        "std": 0.0857,
        "ci95Lo": -0.012,
        "ci95Hi": 0.2657
      },
      "in_engine": {
        "mean": 1.3874,
        "std": 0.1773,
        "ci95Lo": 1.0717,
        "ci95Hi": 1.6879
      },
      "sf_top1": {
        "mean": -0.1921,
        "std": 0.2032,
        "ci95Lo": -0.6113,
        "ci95Hi": 0.1074
      }
    },
    "1400": {
      "loss_sf_lin": {
        "mean": 0.0935,
        "std": 0.0885,
        "ci95Lo": -0.0613,
        "ci95Hi": 0.2382
      },
      "loss_sf_log": {
        "mean": -0.5157,
        "std": 0.1675,
        "ci95Lo": -0.7664,
        "ci95Hi": -0.1344
      },
      "dest_hang_log": {
        "mean": 0.125,
        "std": 0.0827,
        "ci95Lo": -0.0202,
        "ci95Hi": 0.2667
      },
      "in_engine": {
        "mean": 1.5253,
        "std": 0.181,
        "ci95Lo": 1.1505,
        "ci95Hi": 1.8143
      },
      "sf_top1": {
        "mean": -0.215,
        "std": 0.1916,
        "ci95Lo": -0.6002,
        "ci95Hi": 0.1052
      }
    },
    "1600": {
      "loss_sf_lin": {
        "mean": 0.0997,
        "std": 0.0879,
        "ci95Lo": -0.0627,
        "ci95Hi": 0.2471
      },
      "loss_sf_log": {
        "mean": -0.6052,
        "std": 0.1589,
        "ci95Lo": -0.8786,
        "ci95Hi": -0.2206
      },
      "dest_hang_log": {
        "mean": 0.1291,
        "std": 0.0835,
        "ci95Lo": -0.0366,
        "ci95Hi": 0.2625
      },
      "in_engine": {
        "mean": 1.6651,
        "std": 0.193,
        "ci95Lo": 1.266,
        "ci95Hi": 1.965
      },
      "sf_top1": {
        "mean": -0.2372,
        "std": 0.1849,
        "ci95Lo": -0.5804,
        "ci95Hi": 0.1176
      }
    },
    "1800": {
      "loss_sf_lin": {
        "mean": 0.0985,
        "std": 0.0943,
        "ci95Lo": -0.0666,
        "ci95Hi": 0.2596
      },
      "loss_sf_log": {
        "mean": -0.7076,
        "std": 0.1609,
        "ci95Lo": -1.0152,
        "ci95Hi": -0.319
      },
      "dest_hang_log": {
        "mean": 0.1243,
        "std": 0.0894,
        "ci95Lo": -0.0504,
        "ci95Hi": 0.2756
      },
      "in_engine": {
        "mean": 1.8067,
        "std": 0.2131,
        "ci95Lo": 1.3773,
        "ci95Hi": 2.1376
      },
      "sf_top1": {
        "mean": -0.2587,
        "std": 0.1841,
        "ci95Lo": -0.5665,
        "ci95Hi": 0.1016
      }
    },
    "2000": {
      "loss_sf_lin": {
        "mean": 0.0899,
        "std": 0.1072,
        "ci95Lo": -0.0827,
        "ci95Hi": 0.2721
      },
      "loss_sf_log": {
        "mean": -0.8228,
        "std": 0.1755,
        "ci95Lo": -1.2161,
        "ci95Hi": -0.4502
      },
      "dest_hang_log": {
        "mean": 0.1105,
        "std": 0.1014,
        "ci95Lo": -0.0721,
        "ci95Hi": 0.2933
      },
      "in_engine": {
        "mean": 1.9502,
        "std": 0.2409,
        "ci95Lo": 1.4852,
        "ci95Hi": 2.3148
      },
      "sf_top1": {
        "mean": -0.2796,
        "std": 0.1901,
        "ci95Lo": -0.5944,
        "ci95Hi": 0.0787
      }
    },
    "2200": {
      "loss_sf_lin": {
        "mean": 0.0739,
        "std": 0.1259,
        "ci95Lo": -0.1469,
        "ci95Hi": 0.2902
      },
      "loss_sf_log": {
        "mean": -0.9509,
        "std": 0.2023,
        "ci95Lo": -1.4339,
        "ci95Hi": -0.5832
      },
      "dest_hang_log": {
        "mean": 0.0877,
        "std": 0.1198,
        "ci95Lo": -0.1017,
        "ci95Hi": 0.3139
      },
      "in_engine": {
        "mean": 2.0956,
        "std": 0.2756,
        "ci95Lo": 1.5924,
        "ci95Hi": 2.5078
      },
      "sf_top1": {
        "mean": -0.2998,
        "std": 0.2033,
        "ci95Lo": -0.6515,
        "ci95Hi": 0.0684
      }
    },
    "2400": {
      "loss_sf_lin": {
        "mean": 0.0504,
        "std": 0.1495,
        "ci95Lo": -0.2206,
        "ci95Hi": 0.2953
      },
      "loss_sf_log": {
        "mean": -1.0917,
        "std": 0.2394,
        "ci95Lo": -1.6761,
        "ci95Hi": -0.6481
      },
      "dest_hang_log": {
        "mean": 0.056,
        "std": 0.1444,
        "ci95Lo": -0.1625,
        "ci95Hi": 0.3298
      },
      "in_engine": {
        "mean": 2.2428,
        "std": 0.3164,
        "ci95Lo": 1.6899,
        "ci95Hi": 2.7457
      },
      "sf_top1": {
        "mean": -0.3194,
        "std": 0.2236,
        "ci95Lo": -0.7201,
        "ci95Hi": 0.0895
      }
    }
  }
};
  ns.humanEloParams = PARAMS;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PARAMS;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));

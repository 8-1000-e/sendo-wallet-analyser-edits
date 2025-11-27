import { decodeTxData } from './decoder/index.js';
import { getSignerTrades } from './decoder/extractBalances.js';
import type { BirdeyeService } from '../services/api/birdeyes.js';

/**
 * Wrapped SOL mint address - utilisé pour récupérer le prix SOL via BirdEye
 */
const WSOL_MINT = 'So11111111111111111111111111111111111111112';

/**
 * Cache simple pour éviter les appels BirdEye dupliqués
 * Clé: `mint-timestamp` (timestamp arrondi à l'heure pour réduire les duplications)
 */
const priceAnalysisCache = new Map<string, any>();

/**
 * Cache pour le prix SOL par timestamp (arrondi à 5 minutes)
 */
const solPriceCache = new Map<number, number>();

/**
 * Intervalle d'arrondi pour les timestamps (5 minutes = 300 secondes)
 */
const TIMESTAMP_ROUND_INTERVAL = 300;

/**
 * Parse transactions with price analysis for each trade
 * OPTIMIZED VERSION:
 * 1. Parse toutes les transactions en parallèle
 * 2. Déduplique les tokens et analyse une seule fois par token
 * 3. Réutilise les résultats BirdEye pour tous les trades du même token
 * @param transactions Raw transaction data from Helius
 * @param birdeyeService Birdeye service instance for price analysis
 * @returns Array of parsed transactions with trades and price analysis
 */
export const parseTransactionsWithPriceAnalysis = async (transactions: any[], birdeyeService: BirdeyeService) => {
    // ÉTAPE 1: Parser toutes les transactions en parallèle
    const parsedTxsResults = await Promise.all(
        transactions.map(async (transaction) => {
            try {
                const tx = await decodeTxData(transaction);

                if (tx.error === 'SUCCESS') {
                    const signerTrades = getSignerTrades(tx.balances);
                    return {
                        tx,
                        signerTrades,
                        hasTrades: signerTrades.length > 0
                    };
                }
                return null;
            } catch (error) {
                console.error(`Error parsing transaction:`, error);
                return null;
            }
        })
    );

    // Filtrer les résultats null
    const validParsedTxs = parsedTxsResults.filter((result): result is { tx: any; signerTrades: any[]; hasTrades: boolean } =>
        result !== null && result.hasTrades
    );

    // ÉTAPE 2: Collecter tous les trades avec leur token et timestamp
    // On déduplique par token+timestamp (arrondi à l'heure) pour éviter les appels dupliqués
    interface TradeWithTimestamp {
        mint: string;
        timestamp: number;
        tx: any;
        trade: any;
    }

    const tradesToAnalyze: TradeWithTimestamp[] = [];

    validParsedTxs.forEach(({ tx, signerTrades }) => {
        signerTrades.forEach((tokenTrade) => {
            // Only analyze tokens with actual changes
            if (tokenTrade.uiChange !== 0) {
                const blockTime = typeof tx.blockTime === 'string' ? parseInt(tx.blockTime) : tx.blockTime;
                tradesToAnalyze.push({
                    mint: tokenTrade.mint,
                    timestamp: blockTime,
                    tx,
                    trade: tokenTrade
                });
            }
        });
    });

    // ÉTAPE 3: Créer un map de déduplication par token+timestamp (arrondi à l'heure)
    // Clé: `mint-timestampHour` → évite les appels BirdEye dupliqués pour le même token à la même heure
    const uniqueAnalyses = new Map<string, { mint: string; timestamp: number; trades: TradeWithTimestamp[] }>();

    tradesToAnalyze.forEach((tradeData) => {
        // Arrondir le timestamp à l'heure pour dédupliquer
        const timestampHour = Math.floor(tradeData.timestamp / 3600) * 3600;
        const cacheKey = `${tradeData.mint}-${timestampHour}`;

        if (!uniqueAnalyses.has(cacheKey)) {
            uniqueAnalyses.set(cacheKey, {
                mint: tradeData.mint,
                timestamp: tradeData.timestamp, // Initialiser avec le premier timestamp
                trades: []
            });
        }

        const analysisData = uniqueAnalyses.get(cacheKey)!;
        // Utiliser le timestamp minimum pour avoir l'historique complet
        analysisData.timestamp = Math.min(analysisData.timestamp, tradeData.timestamp);
        analysisData.trades.push(tradeData);
    });

    // ÉTAPE 4a: Collecter les timestamps uniques pour récupérer le prix SOL (arrondi à 5 min)
    const uniqueTimestampRounded = new Set<number>();
    tradesToAnalyze.forEach((tradeData) => {
        const timestampRounded = Math.floor(tradeData.timestamp / TIMESTAMP_ROUND_INTERVAL) * TIMESTAMP_ROUND_INTERVAL;
        uniqueTimestampRounded.add(timestampRounded);
    });

    // ÉTAPE 4b: Récupérer le prix SOL pour chaque timestamp unique (en parallèle)
    const solPricePromises = Array.from(uniqueTimestampRounded).map(async (timestampRounded) => {
        // Vérifier le cache d'abord
        if (solPriceCache.has(timestampRounded)) {
            return { timestampRounded, price: solPriceCache.get(timestampRounded)! };
        }

        try {
            const solAnalysis = await birdeyeService.getPriceAnalysis(WSOL_MINT, timestampRounded);
            const price = solAnalysis?.purchasePrice ?? 0;

            // Mettre en cache
            if (solPriceCache.size > 500) {
                const entries = Array.from(solPriceCache.entries());
                entries.slice(0, 250).forEach(([key]) => solPriceCache.delete(key));
            }
            solPriceCache.set(timestampRounded, price);

            return { timestampRounded, price };
        } catch (error) {
            console.error(`Error fetching SOL price for timestamp ${timestampRounded}:`, error);
            return { timestampRounded, price: 0 };
        }
    });

    const solPrices = await Promise.all(solPricePromises);
    const solPriceByTimestamp = new Map(solPrices.map(({ timestampRounded, price }) => [timestampRounded, price]));

    // ÉTAPE 4c: Analyser les prix BirdEye pour les tokens (une seule fois par token+timestamp arrondi) en parallèle
    const analysisPromises = Array.from(uniqueAnalyses.entries()).map(async ([cacheKey, analysisData]) => {
        try {
            // Vérifier le cache d'abord
            let priceAnalysis = priceAnalysisCache.get(cacheKey);

            if (!priceAnalysis) {
                // Analyser avec le timestamp exact du trade (pas arrondi)
                priceAnalysis = await birdeyeService.getPriceAnalysis(analysisData.mint, analysisData.timestamp);

                if (priceAnalysis) {
                    // Mettre en cache (limiter la taille du cache pour éviter les fuites mémoire)
                    if (priceAnalysisCache.size > 1000) {
                        // Supprimer les 500 plus anciennes entrées
                        const entries = Array.from(priceAnalysisCache.entries());
                        entries.slice(0, 500).forEach(([key]) => priceAnalysisCache.delete(key));
                    }
                    priceAnalysisCache.set(cacheKey, priceAnalysis);
                }
            }

            return {
                cacheKey,
                priceAnalysis,
                trades: analysisData.trades
            };
        } catch (error) {
            console.error(`Error analyzing price for token ${analysisData.mint}:`, error);
            return {
                cacheKey,
                priceAnalysis: null,
                trades: analysisData.trades
            };
        }
    });

    // Exécuter toutes les analyses BirdEye en parallèle
    const analyses = await Promise.all(analysisPromises);

    // ÉTAPE 5: Mapper les résultats BirdEye aux trades (par cacheKey)
    const priceAnalysisByCacheKey = new Map(
        analyses.map(analysis => [analysis.cacheKey, analysis.priceAnalysis])
    );

    // ÉTAPE 6: Construire les transactions parsées avec les analyses de prix
    const parsedTransactionsArray: any[] = [];

    validParsedTxs.forEach(({ tx, signerTrades }) => {
        // Récupérer le prix SOL pour cette transaction (arrondi à 5 min)
        const blockTime = typeof tx.blockTime === 'string' ? parseInt(tx.blockTime) : tx.blockTime;
        const timestampRounded = Math.floor(blockTime / TIMESTAMP_ROUND_INTERVAL) * TIMESTAMP_ROUND_INTERVAL;
        const solPriceUSD = solPriceByTimestamp.get(timestampRounded) ?? 0;

        const trades = signerTrades.map((tokenTrade) => {
            const tradeData: any = {
                mint: tokenTrade.mint,
                tokenBalance: tokenTrade,
                tradeType: tokenTrade.changeType,
                priceAnalysis: null,
                // Fields expected by analysisWorker
                tokenSymbol: undefined,
                volume: 0,
                missedATH: 0,
                gainLoss: 0
            };

            // Utiliser l'analyse de prix mise en cache pour ce token
            if (tokenTrade.uiChange !== 0) {
                // Recalculer le cacheKey pour retrouver l'analyse (arrondi à l'heure pour les tokens)
                const timestampHour = Math.floor(blockTime / 3600) * 3600;
                const cacheKey = `${tokenTrade.mint}-${timestampHour}`;

                const priceAnalysis = priceAnalysisByCacheKey.get(cacheKey);

                if (priceAnalysis) {
                    tradeData.priceAnalysis = {
                        purchasePrice: priceAnalysis.purchasePrice,
                        currentPrice: priceAnalysis.currentPrice,
                        athPrice: priceAnalysis.athPrice,
                        athTimestamp: priceAnalysis.athTimestamp,
                        priceHistoryPoints: priceAnalysis.priceHistory.length
                    };

                    // Calculate metrics for analysisWorker
                    const tokenAmount = Math.abs(tokenTrade.uiChange);
                    const purchasePrice = priceAnalysis.purchasePrice;
                    const currentPrice = priceAnalysis.currentPrice;
                    const athPrice = priceAnalysis.athPrice;

                    // Note: tokenSymbol should be enriched separately via Helius metadata
                    tradeData.volume = tokenAmount * purchasePrice; // Volume in USD
                    tradeData.missedATH = athPrice > 0 ? ((athPrice - currentPrice) / athPrice) * 100 : 0;
                    tradeData.gainLoss = purchasePrice > 0 ? ((currentPrice - purchasePrice) / purchasePrice) * 100 : 0;
                }
            }

            return tradeData;
        });

        parsedTransactionsArray.push({
            signature: tx.signature,
            recentBlockhash: tx.recentBlockhash,
            blockTime: tx.blockTime,
            fee: tx.fee,
            error: tx.error,
            status: tx.status,
            accounts: tx.accounts,
            balances: {
                signerAddress: tx.balances.signerAddress,
                solBalance: tx.balances.signerSolBalance,
                tokenBalances: tx.balances.signerTokenBalances,
            },
            trades: trades,
            // Prix SOL au moment de la transaction (récupéré via BirdEye)
            solPriceUSD: solPriceUSD
        });
    });

    return parsedTransactionsArray;
};

/**
 * Calculate global summary of all trades
 *
 * IMPORTANT - Calculs mathématiques corrects:
 * - Les pourcentages ne s'additionnent PAS directement
 * - On calcule le PnL en USD, puis  on dérive le % global
 * - Le % global = (Total PnL USD / Total Investi USD) * 100
 *
 * @param transactions Parsed transactions with trades and price analysis
 * @returns Global summary with overview, volume, performance, best/worst trades, and tokens
 */
export const calculateGlobalSummary = (transactions: any[]) => {
    const summary = {
        totalTransactions: transactions.length,
        totalTrades: 0,
        uniqueTokens: new Set<string>(),
        totalVolumeUSD: 0,
        totalVolumeSOL: 0,
        totalTokensTraded: 0,
        // Valeurs en USD pour calculs corrects
        totalInvestedUSD: 0,      // Somme des (tokenAmount * purchasePrice)
        totalCurrentValueUSD: 0,  // Somme des (tokenAmount * currentPrice)
        totalPnLUSD: 0,           // totalCurrentValueUSD - totalInvestedUSD
        totalAthValueUSD: 0,      // Somme des (tokenAmount * athPrice) - potentiel max
        totalMissedPotentialUSD: 0, // totalAthValueUSD - totalCurrentValueUSD
        profitableTrades: 0,
        losingTrades: 0,
        bestTrade: null as any,
        worstTrade: null as any,
        tokens: new Map<string, any>(),
        purchases: 0,
        sales: 0,
        noChange: 0
    };

    transactions.forEach(transaction => {
        // Récupérer le prix SOL pour cette transaction (0 si non disponible)
        const solPriceUSD = transaction.solPriceUSD ?? 0;

        // Calculate total SOL volume (absolute value of SOL balance changes)
        if (transaction.balances?.solBalance?.uiChange) {
            const solChange = Math.abs(transaction.balances.solBalance.uiChange);
            summary.totalVolumeSOL += solChange;

            // Convertir le volume SOL en USD si le prix est disponible
            if (solPriceUSD > 0) {
                summary.totalVolumeUSD += solChange * solPriceUSD;
            }
        }

        if (transaction.trades && transaction.trades.length > 0) {
            transaction.trades.forEach((trade: any) => {
                // Count trade types for ALL trades (including no_change)
                if (trade.tradeType === 'increase') {
                    summary.purchases++;
                } else if (trade.tradeType === 'decrease') {
                    summary.sales++;
                } else if (trade.tradeType === 'no_change') {
                    summary.noChange++;
                }

                // Skip trades with no actual change (uiChange = 0) for performance calculations
                if (Math.abs(trade.tokenBalance.uiChange) === 0) {
                    return;
                }

                summary.totalTrades++;
                summary.uniqueTokens.add(trade.mint);

                if (trade.priceAnalysis) {
                    const { purchasePrice, currentPrice, athPrice } = trade.priceAnalysis;

                    // Calculs en VALEUR ABSOLUE (USD) - pas en pourcentage
                    const tokenAmount = Math.abs(trade.tokenBalance.uiChange);
                    const investedUSD = tokenAmount * purchasePrice;  // Valeur à l'achat
                    const currentValueUSD = tokenAmount * currentPrice; // Valeur actuelle
                    const athValueUSD = tokenAmount * athPrice;       // Valeur à l'ATH
                    const pnlUSD = currentValueUSD - investedUSD;     // Profit/Perte en USD

                    // Pourcentage pour CE trade uniquement (utilisé pour best/worst)
                    const gainLossPercent = purchasePrice > 0
                        ? ((currentPrice - purchasePrice) / purchasePrice) * 100
                        : 0;

                    // Accumulation des VALEURS (pas des pourcentages)
                    summary.totalTokensTraded += tokenAmount;
                    summary.totalVolumeUSD += investedUSD;
                    summary.totalInvestedUSD += investedUSD;
                    summary.totalCurrentValueUSD += currentValueUSD;
                    summary.totalAthValueUSD += athValueUSD;

                    if (pnlUSD > 0) {
                        summary.profitableTrades++;
                    } else {
                        summary.losingTrades++;
                    }

                    // Calculer PnL en SOL si le prix est disponible
                    const pnlSOL = solPriceUSD > 0 ? pnlUSD / solPriceUSD : 0;
                    const investedSOL = solPriceUSD > 0 ? investedUSD / solPriceUSD : 0;

                    // Track best and worst trades (par % car on compare des trades individuels)
                    if (!summary.bestTrade || gainLossPercent > summary.bestTrade.gainLossPercent) {
                        summary.bestTrade = {
                            mint: trade.mint,
                            gainLossPercent: gainLossPercent,
                            pnlUSD: pnlUSD,
                            pnlSOL: pnlSOL,
                            investedUSD: investedUSD,
                            investedSOL: investedSOL,
                            solPriceUSD: solPriceUSD,
                            signature: transaction.signature[0],
                            blockTime: transaction.blockTime
                        };
                    }

                    if (!summary.worstTrade || gainLossPercent < summary.worstTrade.gainLossPercent) {
                        summary.worstTrade = {
                            mint: trade.mint,
                            gainLossPercent: gainLossPercent,
                            pnlUSD: pnlUSD,
                            pnlSOL: pnlSOL,
                            investedUSD: investedUSD,
                            investedSOL: investedSOL,
                            solPriceUSD: solPriceUSD,
                            signature: transaction.signature[0],
                            blockTime: transaction.blockTime
                        };
                    }

                    // Aggregate by token - avec valeurs USD
                    if (!summary.tokens.has(trade.mint)) {
                        summary.tokens.set(trade.mint, {
                            mint: trade.mint,
                            trades: 0,
                            totalTokensTraded: 0,
                            totalInvestedUSD: 0,
                            totalCurrentValueUSD: 0,
                            totalAthValueUSD: 0,
                            bestGainLossPercent: -Infinity,
                            worstGainLossPercent: Infinity
                        });
                    }

                    const tokenData = summary.tokens.get(trade.mint);
                    tokenData.trades++;
                    tokenData.totalTokensTraded += tokenAmount;
                    tokenData.totalInvestedUSD += investedUSD;
                    tokenData.totalCurrentValueUSD += currentValueUSD;
                    tokenData.totalAthValueUSD += athValueUSD;
                    tokenData.bestGainLossPercent = Math.max(tokenData.bestGainLossPercent, gainLossPercent);
                    tokenData.worstGainLossPercent = Math.min(tokenData.worstGainLossPercent, gainLossPercent);
                }
            });
        }
    });

    // Calculs finaux - DÉRIVÉS des valeurs USD
    summary.totalPnLUSD = summary.totalCurrentValueUSD - summary.totalInvestedUSD;
    summary.totalMissedPotentialUSD = summary.totalAthValueUSD - summary.totalCurrentValueUSD;

    // Calcul des pourcentages GLOBAUX (dérivés des valeurs USD)
    const globalGainLossPercent = summary.totalInvestedUSD > 0
        ? (summary.totalPnLUSD / summary.totalInvestedUSD) * 100
        : 0;

    const globalMissedPotentialPercent = summary.totalAthValueUSD > 0
        ? (summary.totalMissedPotentialUSD / summary.totalAthValueUSD) * 100
        : 0;

    // Convert tokens map to array avec calculs corrects
    const tokensArray = Array.from(summary.tokens.values()).map(token => {
        const tokenPnLUSD = token.totalCurrentValueUSD - token.totalInvestedUSD;
        const tokenMissedUSD = token.totalAthValueUSD - token.totalCurrentValueUSD;

        // Pourcentage pondéré par le volume investi
        const tokenGainLossPercent = token.totalInvestedUSD > 0
            ? (tokenPnLUSD / token.totalInvestedUSD) * 100
            : 0;

        const tokenMissedPercent = token.totalAthValueUSD > 0
            ? (tokenMissedUSD / token.totalAthValueUSD) * 100
            : 0;

        return {
            mint: token.mint,
            trades: token.trades,
            totalTokensTraded: token.totalTokensTraded,
            // Valeurs USD (nombres bruts)
            totalInvestedUSD: token.totalInvestedUSD,
            totalCurrentValueUSD: token.totalCurrentValueUSD,
            totalAthValueUSD: token.totalAthValueUSD,
            pnlUSD: tokenPnLUSD,
            missedPotentialUSD: tokenMissedUSD,
            // Pourcentages calculés correctement (nombres)
            gainLossPercent: tokenGainLossPercent,
            missedPotentialPercent: tokenMissedPercent,
            // Best/worst pour ce token
            bestGainLossPercent: token.bestGainLossPercent === -Infinity ? 0 : token.bestGainLossPercent,
            worstGainLossPercent: token.worstGainLossPercent === Infinity ? 0 : token.worstGainLossPercent,
            // Moyennes
            averageInvestedUSD: token.totalInvestedUSD / token.trades
        };
    });

    return {
        overview: {
            totalTransactions: summary.totalTransactions,
            totalTrades: summary.totalTrades,
            uniqueTokens: summary.uniqueTokens.size,
            profitableTrades: summary.profitableTrades,
            losingTrades: summary.losingTrades,
            winRate: summary.totalTrades > 0 ? (summary.profitableTrades / summary.totalTrades) * 100 : 0,
            purchases: summary.purchases,
            sales: summary.sales,
            noChange: summary.noChange
        },
        volume: {
            totalTokensTraded: summary.totalTokensTraded,
            totalVolumeUSD: summary.totalVolumeUSD,
            totalVolumeSOL: summary.totalVolumeSOL,
            averageTradeSizeUSD: summary.totalTrades > 0 ? summary.totalVolumeUSD / summary.totalTrades : 0
        },
        performance: {
            // Valeurs USD brutes (nombres)
            totalInvestedUSD: summary.totalInvestedUSD,
            totalCurrentValueUSD: summary.totalCurrentValueUSD,
            totalPnLUSD: summary.totalPnLUSD,
            // Pourcentage GLOBAL calculé correctement (pondéré par volume)
            globalGainLossPercent: globalGainLossPercent,
            // Potentiel manqué
            totalMissedPotentialUSD: summary.totalMissedPotentialUSD,
            globalMissedPotentialPercent: globalMissedPotentialPercent
        },
        bestTrade: summary.bestTrade ? {
            mint: summary.bestTrade.mint,
            gainLossPercent: summary.bestTrade.gainLossPercent,
            pnlUSD: summary.bestTrade.pnlUSD,
            pnlSOL: summary.bestTrade.pnlSOL,
            investedUSD: summary.bestTrade.investedUSD,
            investedSOL: summary.bestTrade.investedSOL,
            solPriceUSD: summary.bestTrade.solPriceUSD,
            signature: summary.bestTrade.signature,
            blockTime: summary.bestTrade.blockTime
        } : null,
        worstTrade: summary.worstTrade ? {
            mint: summary.worstTrade.mint,
            gainLossPercent: summary.worstTrade.gainLossPercent,
            pnlUSD: summary.worstTrade.pnlUSD,
            pnlSOL: summary.worstTrade.pnlSOL,
            investedUSD: summary.worstTrade.investedUSD,
            investedSOL: summary.worstTrade.investedSOL,
            solPriceUSD: summary.worstTrade.solPriceUSD,
            signature: summary.worstTrade.signature,
            blockTime: summary.worstTrade.blockTime
        } : null,
        tokens: tokensArray.sort((a, b) => b.totalInvestedUSD - a.totalInvestedUSD)
    };
};
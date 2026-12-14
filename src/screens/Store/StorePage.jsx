import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useAppContext } from '../../context/AppContext';
import CategoryScroller from '../../components/common/CategoryScroller';
import { getStoreById, getStoreBySlug, resolveOrAssignStoreSlug, clearStoreCache } from '../../services/storeFirestoreService';
import 'react-virtualized/styles.css';
import noDataFound from '../../assets/images/noDataFound@3x.png';
import VirtualizedProductGrid from '../../components/common/VirtualizedProductGrid';
import { fetchAllProducts, fetchProductsByStoreAndCategory } from '../../services/productService';
import QRCode from 'qrcode';
import { Download, Store as StoreIcon, Phone, MapPin, Copy, Check, ShoppingCart, ArrowRight, Search, X } from 'lucide-react';
import appLogo from '../../assets/images/appLogo@2x.png';
import { getCategoryById, getActiveCategories, updateUserRole } from '../../services/firestore';
import LoadingSpinner from '../../components/common/LoadingSpinner';
import { getSubCategories } from '../../services/subcategoryService';
import { getImageBlobFromStorage } from '../../services/firebaseStorageService';
import SEO from '../../components/common/SEO';
import SubscriptionPlanModal from '../../components/vendor/SubscriptionPlanModal';
import { doc, getDoc, setDoc, collection, query, where, getDocs, serverTimestamp } from 'firebase/firestore';
import { db } from '../../firebase';
import StoreCartDrawer from '../../components/cart/StoreCartDrawer';
import { createCashfreeOrder, initiateCashfreeWebCheckout, verifyCashfreeOrder } from '../../services/cashfreeService';
import { getStoreSubscriptionState, isStoreOwnerUser } from '../../utils/storeStatusUtils';

const StorePage = () => {
  const { id: storeIdParam, slug: storeSlugParam } = useParams();
  const navigate = useNavigate();
  const { user, setActiveStore, getStoreCartCount, getStoreCartTotals } = useAppContext();
  const qrCanvasRef = useRef(null);

  // State for store data
  const [store, setStore] = useState(null);
  const [isStoreLoading, setIsStoreLoading] = useState(true);
  const [isCartDrawerOpen, setIsCartDrawerOpen] = useState(false);

  const storeId = store?.id || storeIdParam || '';
  const storeCartCount = getStoreCartCount(storeId);
  const { totalPrice: storeCartTotal } = getStoreCartTotals(storeId);

  // State for category filtering
  const [selectedCategory, setSelectedCategory] = useState(null);
  const [categories, setCategories] = useState([]);
  // State for products
  const [products, setProducts] = useState([]);
  const [allStoreProducts, setAllStoreProducts] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoadingProducts, setIsLoadingProducts] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [lastDoc, setLastDoc] = useState(null);
  const [hasMore, setHasMore] = useState(false);

  const [qrCodeUrl, setQrCodeUrl] = useState('');
  const observerTarget = useRef(null);
  const isFetchingRef = useRef(false);
  const lastDocRef = useRef(null);

  const categoryRef = useRef(selectedCategory);
  const storeIdRef = useRef(storeId);

  const [isPlanModalOpen, setIsPlanModalOpen] = useState(false);
  const [paymentLoading, setPaymentLoading] = useState(false);

  const {
    isPaymentPending,
    subscriptionEndDate,
    isExpired: isSubscriptionExpired,
    isPaid: isStorePaid,
    canManageProducts,
  } = getStoreSubscriptionState(store);

  const handleLaunchPayment = async (planId = '12_months', amount = 2999) => {
    if (!store || !user) return;
    try {
      setPaymentLoading(true);
      const timestamp = Date.now();
      let targetStoreRef = null;
      const storeDocId = store.id || storeId;

      if (storeDocId) {
        const candidateRef = doc(db, 'stores', storeDocId);
        const snap = await getDoc(candidateRef);
        if (snap.exists()) {
          targetStoreRef = candidateRef;
        }
      }

      const currentUserId = user?.uid || user?.providerData?.[0]?.uid || '';

      if (!targetStoreRef && currentUserId) {
        const q = query(collection(db, 'stores'), where('userId', '==', currentUserId));
        const snap = await getDocs(q);
        if (!snap.empty) {
          targetStoreRef = snap.docs[0].ref;
        }
      }

      const activeStoreId = targetStoreRef ? targetStoreRef.id : (storeDocId || currentUserId);
      const orderId = `order_${activeStoreId}_${timestamp}`;
      const returnUrl = `${window.location.origin}/payment-status?order_id=${orderId}`;

      // Create Cashfree order FIRST so failed API calls never overwrite store paymentStatus
      const cashfreeOrder = await createCashfreeOrder({
        orderId,
        orderAmount: amount,
        customerName: store.storeName,
        customerEmail: store.email,
        customerPhone: store.phoneNumber,
        returnUrl,
      });

      if (cashfreeOrder && cashfreeOrder.payment_session_id) {
        if (targetStoreRef) {
          const updateFields = {
            subscriptionPlan: planId,
            subscriptionAmount: amount,
            paymentOrderId: orderId,
            updatedAt: serverTimestamp(),
          };
          if (!isStorePaid) {
            updateFields.paymentStatus = 'pending';
          }
          await setDoc(targetStoreRef, updateFields, { merge: true });
          clearStoreCache(targetStoreRef.id);
        }
        await initiateCashfreeWebCheckout(cashfreeOrder.payment_session_id);
      } else {
        throw new Error('Could not obtain Cashfree payment session ID.');
      }
    } catch (error) {
      console.error('Payment error:', error);
      alert('Error launching payment: ' + (error.message || 'Please try again.'));
    } finally {
      setPaymentLoading(false);
    }
  };

  const handleSelectRenewalPlan = (plan) => {
    setIsPlanModalOpen(false);
    handleLaunchPayment(plan.id, plan.price);
  };

  useEffect(() => {
    categoryRef.current = selectedCategory;
    storeIdRef.current = storeId;
  }, [selectedCategory, storeId]);

  // Check if current user owns this store (matches both UID and email)
  const isStoreOwner = useMemo(() => {
    return isStoreOwnerUser(store, user);
  }, [user, store]);

  // --- Data Fetching ---
  // Fetch store details (force fresh on mount & when tab regains focus)
  useEffect(() => {
    const targetId = storeIdParam;
    const targetSlug = storeSlugParam;
    if (!targetId && !targetSlug) return;

    let isCancelled = false;
    setSearchQuery('');
    setAllStoreProducts([]);
    const fetchStoreDetails = async (showSpinner = true) => {
      if (showSpinner) setIsStoreLoading(true);
      try {
        let storeData = null;
        if (targetId) {
          storeData = await getStoreById(targetId, true);
        } else if (targetSlug) {
          storeData = await getStoreBySlug(targetSlug, true);
        }

        if (!isCancelled) {
          setStore(storeData);
          if (setActiveStore) {
            setActiveStore(storeData);
          }
        }
      } catch (err) {
        console.error('Error fetching store details:', err);
      } finally {
        if (showSpinner && !isCancelled) {
          setIsStoreLoading(false);
        }
      }
    };

    fetchStoreDetails(true);

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        fetchStoreDetails(false);
      }
    };
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      isCancelled = true;
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      if (setActiveStore) {
        setActiveStore(null);
      }
    };
  }, [storeIdParam, storeSlugParam, setActiveStore]);

  // Auto-reconcile pending payment orders if Cashfree already marks them PAID
  useEffect(() => {
    if (!store?.id || !isStoreOwner || !isPaymentPending || !store?.paymentOrderId) return;
    let isCancelled = false;

    const reconcilePayment = async () => {
      try {
        const orderDetails = await verifyCashfreeOrder(store.paymentOrderId);
        if (orderDetails?.order_status === 'PAID' && !isCancelled) {
          const plan = store.subscriptionPlan || '12_months';
          const days = plan === '3_months' ? 90 : 365;
          const startDate = new Date();
          const endDate = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

          const storeRef = doc(db, 'stores', store.id);
          await setDoc(storeRef, {
            paymentStatus: 'PAID',
            vendorStatus: 'approved',
            subscriptionStartDate: startDate,
            subscriptionEndDate: endDate,
            updatedAt: serverTimestamp(),
          }, { merge: true });

          if (store.userId || store.email) {
            await updateUserRole(store.userId, 'vendor', store.email);
          }

          clearStoreCache(store.id);
          const refreshed = await getStoreById(store.id, true);
          if (!isCancelled && refreshed) {
            setStore(refreshed);
            if (setActiveStore) setActiveStore(refreshed);
          }
        }
      } catch {
        // Order not yet paid or still pending
      }
    };

    reconcilePayment();
    return () => {
      isCancelled = true;
    };
  }, [store?.id, store?.paymentOrderId, isStoreOwner, isPaymentPending, setActiveStore]);

  const [storeSlug, setStoreSlug] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!store) {
      setStoreSlug('');
      return;
    }
    if (store.slug) {
      setStoreSlug(store.slug);
    } else {
      const base = (store.storeName || 'shop')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
      setStoreSlug(base);

      resolveOrAssignStoreSlug(store).then((uniqueSlug) => {
        if (uniqueSlug) {
          setStoreSlug(uniqueSlug);
        }
      }).catch((err) => {
        console.error('Error resolving store slug:', err);
      });
    }
  }, [store]);

  const handleCopyLink = async () => {
    if (!storeSlug) return;
    const link = `https://dealzhub.co.in/shop/${storeSlug}`;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(link);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = link;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy link:', err);
    }
  };

  // Generate QR Code
  useEffect(() => {
    if (!storeId || !isStoreOwner || !storeSlug) return;

    const generateQRCode = async () => {
      try {
        const deepLink = `https://dealzhub.co.in/shop/${storeSlug}`;
        const qrDataUrl = await QRCode.toDataURL(deepLink, {
          width: 250,
          margin: 2,
          color: {
            dark: '#000000',
            light: '#FFFFFF'
          }
        });
        setQrCodeUrl(qrDataUrl);
      } catch (error) {
        console.error('Error generating QR code:', error);
      }
    };

    generateQRCode();
  }, [storeId, isStoreOwner, storeSlug]);

  // Fetch products when storeId or selectedCategory changes
  useEffect(() => {
    if (!storeId) return;

    const fetchProducts = async () => {
      setIsLoadingProducts(true);
      setProducts([]);
      setLastDoc(null);
      lastDocRef.current = null;
      setHasMore(false);
      isFetchingRef.current = false;
      try {
        const catId = selectedCategory === 'all' ? null : selectedCategory;
        const response = await fetchProductsByStoreAndCategory(storeId, catId, 12, null);
        setProducts(response.products);
        setLastDoc(response.lastDoc);
        lastDocRef.current = response.lastDoc;
        setHasMore(response.hasMore);
      } catch (error) {
        console.error('Error fetching store products:', error);
        setProducts([]);
      } finally {
        setIsLoadingProducts(false);
      }
    };

    fetchProducts();
  }, [storeId, selectedCategory]);

  const handleLoadMore = async () => {
    if (!hasMore || isLoadingMore || isLoadingProducts || isFetchingRef.current) return;

    const currentCategory = selectedCategory;
    const currentStoreId = storeId;

    isFetchingRef.current = true;
    setIsLoadingMore(true);
    try {
      const catId = selectedCategory === 'all' ? null : selectedCategory;
      const response = await fetchProductsByStoreAndCategory(storeId, catId, 12, lastDocRef.current);
      
      if (categoryRef.current !== currentCategory || storeIdRef.current !== currentStoreId) {
        isFetchingRef.current = false;
        setIsLoadingMore(false);
        return;
      }

      setProducts(prev => [...prev, ...response.products]);
      setLastDoc(response.lastDoc);
      lastDocRef.current = response.lastDoc;
      setHasMore(response.hasMore);
    } catch (error) {
      console.error('Error loading more store products:', error);
    } finally {
      setIsLoadingMore(false);
      isFetchingRef.current = false;
    }
  };

  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && hasMore && !isLoadingMore && !isLoadingProducts) {
          handleLoadMore();
        }
      },
      { threshold: 1.0 }
    );

    if (observerTarget.current) {
      observer.observe(observerTarget.current);
    }

    return () => {
      if (observerTarget.current) {
        observer.unobserve(observerTarget.current);
      }
    };
  }, [hasMore, isLoadingMore, isLoadingProducts, lastDoc]);

  // Fetch store categories: from store document, store products, or all active categories
  useEffect(() => {
    const fetchCategory = async () => {
      if (!store) return;
      try {
        let catIds = [];
        if (Array.isArray(store.categories) && store.categories.length > 0) {
          catIds = [...store.categories];
        } else if (typeof store.categories === 'string' && store.categories.trim() !== '') {
          catIds = [store.categories.trim()];
        }

        // Also query products of this store to collect any categoryIds used by its products
        // and keep the full store catalog ready for instant shop-wide / category search
        const storeDocId = store.id || storeId;
        if (storeDocId) {
          try {
            const q = query(
              collection(db, 'products'),
              where('storeId', '==', storeDocId)
            );
            const snap = await getDocs(q);
            const fullCatalog = snap.docs.map(docSnap => {
              const p = { id: docSnap.id, ...docSnap.data(), store };
              const pCatId = p.categoryId || p.category?.id;
              if (pCatId && !catIds.includes(pCatId)) {
                catIds.push(pCatId);
              }
              return p;
            });
            fullCatalog.sort((a, b) => {
              const aMs = a.createdAt?.toMillis ? a.createdAt.toMillis() : (a.createdAt?.seconds ? a.createdAt.seconds * 1000 : 0);
              const bMs = b.createdAt?.toMillis ? b.createdAt.toMillis() : (b.createdAt?.seconds ? b.createdAt.seconds * 1000 : 0);
              return bMs - aMs;
            });
            setAllStoreProducts(fullCatalog);
          } catch (err) {
            console.warn('Error fetching store product categories:', err);
          }
        }

        let resolvedCategories = [];
        if (catIds.length > 0) {
          const categoryPromises = catIds.map(cId => getCategoryById(cId));
          const fetchedCategories = await Promise.all(categoryPromises);
          resolvedCategories = fetchedCategories.filter(cat => cat !== null && cat !== undefined);
        }

        if (resolvedCategories.length === 0) {
          const allActive = await getActiveCategories();
          resolvedCategories = allActive || [];
        }

        // Strict deduplication by ID and normalized Name
        const seenIds = new Set();
        const seenNames = new Set();
        const uniqueCategories = [];

        for (const cat of resolvedCategories) {
          if (!cat || !cat.id) continue;
          const normName = (cat.name || '').trim().toLowerCase();
          if (!seenIds.has(cat.id) && (!normName || !seenNames.has(normName))) {
            seenIds.add(cat.id);
            if (normName) seenNames.add(normName);
            uniqueCategories.push(cat);
          }
        }

        setCategories(uniqueCategories);
      } catch (error) {
        console.error('Error fetching categories for store:', error);
        try {
          const allActive = await getActiveCategories();
          const seen = new Set();
          const unique = (allActive || []).filter(c => {
            const n = (c.name || '').trim().toLowerCase();
            if (!seen.has(n)) {
              seen.add(n);
              return true;
            }
            return false;
          });
          setCategories(unique);
        } catch {
          setCategories([]);
        }
      }
    };

    fetchCategory();
  }, [store, storeId]);

  // --- Filtering ---

  const handleCategoryClick = useCallback((categoryId) => {
    setSelectedCategory(categoryId);
  }, []);

  const [subCategories, setSubCategories] = useState([]);
  const [selectedSubCategoryId, setSelectedSubCategoryId] = useState(null);
  const [isSubCategoriesLoading, setIsSubCategoriesLoading] = useState(false);

  useEffect(() => {
    if (!storeId || !selectedCategory) {
      setSubCategories([]);
      setSelectedSubCategoryId(null);
      return;
    }

    const fetchSubCategories = async () => {
      setIsSubCategoriesLoading(true);
      try {
        const subs = await getSubCategories(storeId, selectedCategory);
        setSubCategories(subs);
      } catch (error) {
        console.error('Error fetching subcategories:', error);
        setSubCategories([]);
      } finally {
        setIsSubCategoriesLoading(false);
      }
    };

    fetchSubCategories();
    setSelectedSubCategoryId(null); // Reset sub-category filter on main category change
  }, [storeId, selectedCategory]);

  const trimmedSearch = searchQuery.trim();
  const selectedCategoryObj = useMemo(
    () => categories.find(c => c.id === selectedCategory) || null,
    [categories, selectedCategory]
  );

  const filteredProducts = useMemo(() => {
    let baseList = trimmedSearch ? allStoreProducts : products;

    if (trimmedSearch && selectedCategory && selectedCategory !== 'all') {
      baseList = baseList.filter(
        (p) => p.categoryId === selectedCategory || p.category?.id === selectedCategory
      );
    }

    if (selectedSubCategoryId) {
      const selectedSub = subCategories.find(s => s.id === selectedSubCategoryId);
      const targetIds = selectedSub?.matchedIds || [selectedSubCategoryId];
      baseList = baseList.filter((p) =>
        p.subcategoryIds?.some(id => targetIds.includes(id))
      );
    }

    if (trimmedSearch) {
      const searchWords = trimmedSearch.toLowerCase().split(/\s+/).filter(Boolean);
      baseList = baseList.filter((p) => {
        const productNameLower = (p.name || p.nameLower || '').toLowerCase();
        const tokens = Array.isArray(p.searchTokens) ? p.searchTokens : [];
        return searchWords.every((word) =>
          productNameLower.includes(word) || tokens.includes(word)
        );
      });
    }

    return baseList;
  }, [trimmedSearch, allStoreProducts, products, selectedCategory, selectedSubCategoryId, subCategories]);

  // Robust image loader for canvas to avoid CORS/cache errors with remote images
  const loadQrImage = async (url) => {
    if (!url) return null;

    // 1. If local data URL or blob URL (100% same-origin, 0 CORS issues)
    if (url.startsWith('data:') || url.startsWith('blob:')) {
      const img = new Image();
      return new Promise((resolve) => {
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = url;
      });
    }

    // 2. Try CORS Proxy (images.weserv.nl) for remote Firebase Storage / external URLs
    // This allows canvas to load and export remote images with Access-Control-Allow-Origin: *
    try {
      const proxyUrl = `https://images.weserv.nl/?url=${encodeURIComponent(url)}&w=300&h=300&fit=cover&output=png`;
      const img = new Image();
      img.crossOrigin = 'anonymous';
      const loaded = await new Promise((resolve) => {
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = proxyUrl;
      });
      if (loaded) return loaded;
    } catch (err) {
      console.warn('CORS Proxy image load failed:', err);
    }

    // 3. Try alternative CORS proxy (corsproxy.io)
    try {
      const altProxyUrl = `https://corsproxy.io/?${encodeURIComponent(url)}`;
      const res = await fetch(altProxyUrl);
      if (res.ok) {
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        const img = new Image();
        const loaded = await new Promise((resolve) => {
          img.onload = () => resolve(img);
          img.onerror = () => resolve(null);
          img.src = blobUrl;
        });
        if (loaded) return loaded;
      }
    } catch (err) {
      console.warn('Alternative CORS proxy fetch failed:', err);
    }

    // 4. Try Firebase Storage SDK direct getBlob
    try {
      const blob = await getImageBlobFromStorage(url);
      if (blob) {
        const blobUrl = URL.createObjectURL(blob);
        const img = new Image();
        const loaded = await new Promise((resolve) => {
          img.onload = () => resolve(img);
          img.onerror = () => resolve(null);
          img.src = blobUrl;
        });
        if (loaded) return loaded;
      }
    } catch (err) {
      console.warn('Firebase SDK getBlob failed:', err);
    }

    return null;
  };

  // Download QR Code with store logo and store name
  const downloadQRCode = async () => {
    if (!store || !qrCodeUrl) return;

    try {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      // Set canvas size
      canvas.width = 800;
      canvas.height = 1000;

      // White background
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Load and draw QR code
      const qrImage = new Image();
      qrImage.src = qrCodeUrl;
      await new Promise((resolve) => {
        qrImage.onload = resolve;
      });

      const qrSize = 480;
      const qrX = (canvas.width - qrSize) / 2;
      const qrY = 80;
      ctx.drawImage(qrImage, qrX, qrY, qrSize, qrSize);

      // Load Store Logo (prioritize Base64 -> customLogoUrl -> appLogo)
      const customLogoUrl = store.logoBase64 || store.logoUrl || store.logo || store.storeLogo || store.imageUrl || store.image;
      let logo = null;
      if (customLogoUrl) {
        logo = await loadQrImage(customLogoUrl);
      }
      if (!logo) {
        logo = await loadQrImage(appLogo);
      }

      const logoSize = 120;
      const logoX = (canvas.width - logoSize) / 2;
      const logoY = qrY + qrSize + 35;

      if (logo && (logo.naturalWidth || logo.width)) {
        ctx.save();
        const radius = 24;
        ctx.beginPath();
        ctx.moveTo(logoX + radius, logoY);
        ctx.lineTo(logoX + logoSize - radius, logoY);
        ctx.quadraticCurveTo(logoX + logoSize, logoY, logoX + logoSize, logoY + radius);
        ctx.lineTo(logoX + logoSize, logoY + logoSize - radius);
        ctx.quadraticCurveTo(logoX + logoSize, logoY + logoSize, logoX + logoSize - radius, logoY + logoSize);
        ctx.lineTo(logoX + radius, logoY + logoSize);
        ctx.quadraticCurveTo(logoX, logoY + logoSize, logoX, logoY + logoSize - radius);
        ctx.lineTo(logoX, logoY + radius);
        ctx.quadraticCurveTo(logoX, logoY, logoX + radius, logoY);
        ctx.closePath();

        // Background & border for logo
        ctx.fillStyle = '#FFFFFF';
        ctx.fill();
        ctx.strokeStyle = '#E2E8F0';
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.clip();

        // Crop & center logo inside square
        const nw = logo.naturalWidth || logo.width;
        const nh = logo.naturalHeight || logo.height;
        const scale = Math.max(logoSize / nw, logoSize / nh);
        const sw = logoSize / scale;
        const sh = logoSize / scale;
        const sx = (nw - sw) / 2;
        const sy = (nh - sh) / 2;

        ctx.drawImage(logo, sx, sy, sw, sh, logoX, logoY, logoSize, logoSize);
        ctx.restore();
      }

      // Draw store name
      ctx.fillStyle = '#0F172A';
      ctx.font = 'bold 36px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(store.storeName || 'Our Store', canvas.width / 2, logoY + logoSize + 55);

      // Draw subtitle
      ctx.font = '500 22px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
      ctx.fillStyle = '#64748B';
      ctx.fillText('Scan to visit our store', canvas.width / 2, logoY + logoSize + 92);

      // Convert to blob and download
      canvas.toBlob((blob) => {
        if (blob) {
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = `${(store.storeName || 'Store').replace(/\s+/g, '_')}-QRCode.png`;
          link.click();
          URL.revokeObjectURL(url);
        }
      });
    } catch (error) {
      console.error('Error downloading QR code:', error);
    }
  };

  const storeSchema = useMemo(() => {
    if (!store) return null;
    const storeLogo = store.logoUrl || store.logo || 'https://dealzhub.co.in/appLogo@2x.png';
    return {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': ['LocalBusiness', 'Store'],
          '@id': `https://dealzhub.co.in/vendor/${store.id || storeId}#store`,
          name: store.storeName,
          description: `Visit ${store.storeName} on DealzHub. Explore local products, discounts and contact directly in ${store.city || 'Kerala'}.`,
          image: storeLogo,
          telephone: store.phoneNumber || '',
          email: store.email || '',
          url: `https://dealzhub.co.in/vendor/${store.id || storeId}`,
          address: {
            '@type': 'PostalAddress',
            streetAddress: store.address || '',
            addressLocality: store.city || 'Kerala',
            addressRegion: store.state || 'Kerala',
            addressCountry: 'IN',
          },
        },
        {
          '@type': 'BreadcrumbList',
          itemListElement: [
            {
              '@type': 'ListItem',
              position: 1,
              name: 'Home',
              item: 'https://dealzhub.co.in/home',
            },
            {
              '@type': 'ListItem',
              position: 2,
              name: store.storeName,
              item: `https://dealzhub.co.in/vendor/${store.id || storeId}`,
            },
          ],
        },
      ],
    };
  }, [store, storeId]);

  // --- Render ---

  if (isStoreLoading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <LoadingSpinner />
      </div>
    );
  }

  if (!store) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-3xl shadow-xl p-8 max-w-md w-full text-center border border-gray-100 relative overflow-hidden">
          <div className="absolute top-0 left-0 right-0 h-1.5 bg-gradient-to-r from-primaryButtonBackgroundColor to-emerald-400" />
          <div className="w-20 h-20 bg-[#E5EEE9]/60 border border-[#528E6B]/20 rounded-2xl flex items-center justify-center mx-auto mb-5 shadow-xs">
            <StoreIcon className="w-10 h-10 text-[#528E6B]" />
          </div>
          <h1 className="text-2xl font-bold text-gray-900 mb-2">Store Not Found</h1>
          <p className="text-gray-600 text-sm mb-6 leading-relaxed">
            We couldn't find the store you are looking for. It may have been renamed, removed, or the link may be invalid.
          </p>
          <div className="flex flex-col sm:flex-row gap-3">
            <button
              onClick={() => navigate('/home')}
              className="flex-1 bg-primaryButtonBackgroundColor text-white font-semibold py-3 px-6 rounded-full shadow-sm hover:shadow-md hover:bg-[#427256] transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] text-sm cursor-pointer"
            >
              Explore Stores
            </button>
            <button
              onClick={() => window.history.length > 1 ? navigate(-1) : navigate('/home')}
              className="py-3 px-6 bg-secondaryButtonBackgroundColor hover:bg-gray-200 text-gray-800 font-semibold rounded-full border border-gray-200 transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] text-sm cursor-pointer"
            >
              Go Back
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Store status check
  const currentStatus = store.vendorStatus?.toLowerCase() || 'pending';
  if (!isStoreOwner && (currentStatus === 'inactive' || currentStatus === 'rejected')) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-3xl shadow-xl p-8 max-w-md w-full text-center border border-gray-100 relative overflow-hidden">
          <div className="absolute top-0 left-0 right-0 h-1.5 bg-gradient-to-r from-gray-400 to-gray-600" />
          <div className="w-20 h-20 bg-gray-50 border border-gray-100 rounded-2xl flex items-center justify-center mx-auto mb-5 shadow-xs">
            <StoreIcon className="w-10 h-10 text-gray-400" />
          </div>
          <h1 className="text-2xl font-bold text-gray-900 mb-2">Store Unavailable</h1>
          <p className="text-gray-600 text-sm mb-6 leading-relaxed">
            This store is currently inactive or under maintenance and cannot be viewed at this time.
          </p>
          <button
            onClick={() => navigate('/home')}
            className="w-full bg-primaryButtonBackgroundColor text-white font-semibold py-3.5 px-6 rounded-full shadow-sm hover:shadow-md hover:bg-[#427256] transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] text-sm cursor-pointer"
          >
            Discover More Deals
          </button>
        </div>
      </div>
    );
  }

  if (currentStatus === 'rejected' && isStoreOwner) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-3xl shadow-xl p-8 max-w-md w-full text-center border border-gray-100 relative overflow-hidden">
          <div className="absolute top-0 left-0 right-0 h-1.5 bg-gradient-to-r from-rose-500 to-amber-500" />
          <div className="w-20 h-20 bg-rose-50 border border-rose-100 rounded-2xl flex items-center justify-center mx-auto mb-5 shadow-xs">
            <StoreIcon className="w-10 h-10 text-rose-500" />
          </div>
          <span className="inline-block px-3 py-1 bg-rose-100 text-rose-700 rounded-full text-xs font-bold mb-3">
            Store Registration Rejected
          </span>
          <h1 className="text-2xl font-bold text-gray-900 mb-2">Account Action Required</h1>
          <p className="text-gray-600 text-sm mb-6 leading-relaxed">
            This store application was reviewed and rejected by the administration. Please contact our support team or update your details.
          </p>
          <div className="flex flex-col gap-3">
            <button
              onClick={() => navigate('/editstore')}
              className="w-full bg-primaryButtonBackgroundColor text-white font-semibold py-3 px-6 rounded-full shadow-sm hover:shadow-md hover:bg-[#427256] transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] text-sm cursor-pointer"
            >
              Update Store Details
            </button>
            <button
              onClick={() => navigate('/home')}
              className="w-full py-3 px-6 bg-secondaryButtonBackgroundColor hover:bg-gray-200 text-gray-800 font-semibold rounded-full border border-gray-200 transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] text-sm cursor-pointer"
            >
              Return to Home
            </button>
          </div>
        </div>
      </div>
    );
  }

  const getStatusColor = (status) => {
    const s = status?.toLowerCase();
    switch (s) {
      case 'approved':
        return 'bg-green-200/50 text-green-400';
      case 'rejected':
        return 'bg-red-200/50 text-red-400';
      case 'pending':
      default:
        return 'bg-yellow-200/50 text-yellow-400';
    }
  };

  return (
    <main className="min-h-screen bg-white overflow-x-hidden">
      <SEO
        title={`${store.storeName} - Local Store in ${store.city || 'Kerala'}`}
        description={`Explore products, exclusive deals and store updates from ${store.storeName}, located at ${store.address || store.city || 'Kerala'} on DealzHub.`}
        image={store.logoUrl || store.logo || store.storeLogo || store.imageUrl || appLogo}
        url={`/vendor/${storeId}`}
        type="profile"
        schema={storeSchema}
      />
      <div className="max-w-7xl mx-auto px-3 sm:px-4 py-4 sm:py-8 flex flex-col">
        <div className='flex flex-col lg:flex-row justify-between items-start gap-8'>
          <div className='flex-1 min-w-0 w-full mb-2 lg:mb-0'>
            {/* Store Logo placed to the left of Store Name (Desktop & Mobile) */}
            <div className='flex items-start gap-4 mb-3'>
              <div className="shrink-0">
                {store.logoUrl || store.logo || store.storeLogo || store.imageUrl ? (
                  <img
                    src={store.logoUrl || store.logo || store.storeLogo || store.imageUrl}
                    alt={`${store.storeName} logo`}
                    className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl object-cover border border-gray-200 shadow-sm"
                    loading="lazy"
                  />
                ) : (
                  <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl bg-emerald-50 border border-emerald-100 flex items-center justify-center text-emerald-700 font-bold text-2xl shadow-sm">
                    {store.storeName ? store.storeName.charAt(0).toUpperCase() : <StoreIcon className="w-8 h-8 text-[#528E6B]" />}
                  </div>
                )}
              </div>

              <div className="flex-1 min-w-0">
                <h1 className="text-2xl sm:text-3xl font-bold flex flex-wrap gap-2.5 items-center text-gray-900">
                  <span>{store.storeName}</span>
                  <span
                    className={`text-xs px-2.5 py-0.5 rounded-full border font-medium ${getStatusColor(store.vendorStatus)}`}
                  >
                    {store.vendorStatus}
                  </span>
                </h1>
                <p className="text-gray-600 text-sm mt-1">{store.address}{store.city ? `, ${store.city}` : ''}</p>
                {store.phoneNumber && (
                  <p className="text-gray-500 text-xs mt-0.5">📞 {store.phoneNumber}</p>
                )}
                {store.bio && (
                  <p className="text-gray-700 text-sm mt-2.5 max-w-2xl leading-relaxed whitespace-pre-line bg-gray-50/80 p-3 rounded-xl border border-gray-100">
                    {store.bio}
                  </p>
                )}

                <div className="flex items-center gap-2 mt-3">
                  <button
                    type="button"
                    onClick={() => setIsCartDrawerOpen(true)}
                    className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white rounded-full text-xs sm:text-sm font-semibold transition-all shadow-sm hover:shadow-md cursor-pointer"
                  >
                    <ShoppingCart className="w-4 h-4" />
                    <span>Shop Cart</span>
                    {storeCartCount > 0 && (
                      <span className="bg-white text-emerald-800 text-[11px] font-extrabold px-1.5 py-0.2 rounded-full min-w-[18px] text-center">
                        {storeCartCount}
                      </span>
                    )}
                  </button>
                </div>
              </div>
            </div>
            
            {isStoreOwner && (
              <div className='flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-3 mt-4 w-full sm:w-auto'>
                <button
                  onClick={() => navigate('/editstore')}
                  className="w-full sm:w-auto h-11 px-6 bg-red-500/10 rounded-full flex items-center justify-center text-red-700 shadow-sm hover:shadow-md hover:border-gray-300 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] font-medium text-sm"
                >
                  Edit
                </button>
                {isPaymentPending ? (
                  <button
                    onClick={() => {
                      if (store.subscriptionPlan) {
                        handleLaunchPayment(store.subscriptionPlan, store.subscriptionAmount || 2999);
                      } else {
                        setIsPlanModalOpen(true);
                      }
                    }}
                    className="w-full sm:w-auto h-11 px-6 bg-primaryButtonBackgroundColor text-white font-semibold rounded-full flex items-center justify-center border border-gray-200 shadow-sm hover:shadow-md transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] text-sm"
                  >
                    Complete Payment {store.subscriptionAmount ? `(₹${store.subscriptionAmount})` : ''}
                  </button>
                ) : isSubscriptionExpired ? (
                  <button
                    onClick={() => setIsPlanModalOpen(true)}
                    className="w-full sm:w-auto h-11 px-6 bg-primaryButtonBackgroundColor text-white font-semibold rounded-full flex items-center justify-center border border-gray-200 shadow-sm hover:shadow-md transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] text-sm"
                  >
                    Renew Subscription
                  </button>
                ) : (currentStatus === "approved" || currentStatus === "private") ? (
                  <div className="grid grid-cols-2 gap-3 w-full sm:flex sm:w-auto">
                    <button
                      onClick={() => navigate('/add-product')}
                      className="w-full sm:w-auto h-11 px-4 sm:px-6 bg-primaryButtonBackgroundColor text-white rounded-full flex items-center justify-center text-center font-medium text-xs sm:text-sm border border-gray-200 shadow-sm hover:shadow-md hover:border-gray-300 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] whitespace-nowrap"
                    >
                      Add Product
                    </button>
                    <button
                      onClick={() => navigate('/bulk-add-product')}
                      className="w-full sm:w-auto h-11 px-4 sm:px-6 bg-primaryButtonBackgroundColor text-white rounded-full flex items-center justify-center text-center font-medium text-xs sm:text-sm border border-gray-200 shadow-sm hover:shadow-md hover:border-gray-300 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] whitespace-nowrap"
                    >
                      Bulk Add Products
                    </button>
                  </div>
                ) : currentStatus === "pending" ? (
                  <span className="w-full sm:w-auto h-11 px-6 bg-amber-100 text-amber-800 border border-amber-200 rounded-full font-medium text-sm flex items-center justify-center shadow-sm">
                    Wait for approval to add product
                  </span>
                ) : null}
              </div>
            )}
          </div>
          
          {/* QR Code Section - Positioned on right side for desktop, stacked for mobile/tablet */}
          {(currentStatus === "approved" || currentStatus === "private") && isStoreOwner && !isPaymentPending && !isSubscriptionExpired && (
            <div className="w-full lg:w-auto shrink-0 flex flex-col bg-gray-50 p-5 sm:p-6 rounded-xl border border-gray-200 shadow-sm">
              <div className="flex flex-wrap sm:flex-nowrap items-center justify-center sm:justify-start w-full gap-5 sm:gap-6">

                {/* LEFT: QR CODE */}
                <div className="bg-white p-3 rounded-xl shadow-sm border border-gray-100 shrink-0">
                  {qrCodeUrl ? (
                    <img src={qrCodeUrl} alt="Store QR Code" className="w-40 h-40 sm:w-44 sm:h-44" loading="lazy" />
                  ) : (
                    <div className="w-40 h-40 sm:w-44 sm:h-44 bg-gray-200 animate-pulse rounded-lg"></div>
                  )}
                </div>

                <div className="flex flex-col h-full py-1 min-w-0">
                  <div>
                    <h3 className="text-lg font-semibold sm:text-start text-center text-gray-800 truncate">{store.storeName} QR Code</h3>
                    <div className="mt-1.5 flex flex-wrap items-center sm:justify-start justify-center gap-2">
                      <span className="text-xs text-gray-600 font-mono bg-white px-2.5 py-1 rounded-md border border-gray-200 break-all select-all">
                        dealzhub.co.in/shop/{storeSlug}
                      </span>
                      <button
                        onClick={handleCopyLink}
                        type="button"
                        title={copied ? "Copied to clipboard" : "Copy shop link"}
                        aria-label="Copy shop link to clipboard"
                        className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium transition-all duration-200 cursor-pointer shadow-2xs ${
                          copied
                            ? 'bg-emerald-50 border-emerald-300 text-emerald-700'
                            : 'bg-white border-gray-200 text-gray-600 hover:text-gray-900 hover:border-gray-300 hover:bg-gray-100'
                        }`}
                      >
                        {copied ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-600 animate-in fade-in zoom-in duration-200" />
                            <span className="text-xs font-semibold text-emerald-700">Copied!</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5 text-gray-500" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                    <p className="text-xs text-gray-600 sm:text-start text-center mt-2">Customers can scan to visit your shop</p>
                  </div>

                  <button
                    onClick={downloadQRCode}
                    className="mt-4 flex items-center justify-center gap-2 px-4 py-2.5 bg-primaryButtonBackgroundColor text-white rounded-full hover:shadow-md transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] text-sm font-medium"
                  >
                    <Download className="w-4 h-4" />
                    Download QR Code
                  </button>
                </div>

              </div>
            </div>
          )}
        </div>
      </div>

      {(currentStatus === "approved" || currentStatus === "private" || isStoreOwner) && (
        <>
          {categories.length !== 0 && (
            <CategoryScroller
              categories={categories}
              selectedCategory={selectedCategory}
              onCategoryClick={handleCategoryClick}
            />)}

          {/* Shop Product Search Bar */}
          <div className="max-w-7xl mx-auto px-4 mt-1 mb-4">
            <div className="relative max-w-xl">
              <Search className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  selectedCategory && selectedCategory !== 'all'
                    ? `Search in ${selectedCategoryObj?.name || 'category'}...`
                    : 'Search all products in this store...'
                }
                className="w-full pl-10 pr-10 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm text-gray-900 placeholder-gray-400 focus:outline-none focus:bg-white focus:border-primaryButtonBackgroundColor focus:ring-2 focus:ring-primaryButtonBackgroundColor/15 transition-all"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear product search"
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 p-0.5 rounded-full cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {/* Subcategory Filter Chips */}
          {selectedCategory && subCategories.length > 0 && (
            <div 
              className="flex gap-2 overflow-x-auto overflow-y-hidden scrollbar-hide py-2 px-4 max-w-7xl mx-auto -mt-2 mb-4"
              style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }}
            >
              <button
                type="button"
                onClick={() => setSelectedSubCategoryId(null)}
                className={`px-4 py-1.5 rounded-full text-xs font-semibold cursor-pointer border transition-all duration-300 ${
                  !selectedSubCategoryId
                    ? 'bg-primaryButtonBackgroundColor text-white border-transparent shadow-sm'
                    : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                }`}
              >
                All
              </button>
              {subCategories.map((sub) => (
                <button
                  key={sub.id}
                  type="button"
                  onClick={() => setSelectedSubCategoryId(sub.id)}
                  className={`px-4 py-1.5 rounded-full text-xs font-semibold cursor-pointer border whitespace-nowrap transition-all duration-300 ${
                    selectedSubCategoryId === sub.id
                      ? 'bg-primaryButtonBackgroundColor text-white border-transparent shadow-sm'
                      : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  {sub.name}
                </button>
              ))}
            </div>
          )}

          <div className="mt-8 max-w-7xl mx-auto px-4 py-8">
            <h2 className="text-2xl font-bold mb-4">Products</h2>
            {filteredProducts.length > 0 || (!trimmedSearch && isLoadingProducts) ? (
              <>
                <VirtualizedProductGrid
                  products={filteredProducts}
                  isLoading={!trimmedSearch && isLoadingProducts}
                  showCart={true}
                />
                {hasMore && !trimmedSearch && (
                  <div ref={observerTarget} className="flex justify-center mt-8 min-h-[50px]">
                    {isLoadingMore && <LoadingSpinner />}
                  </div>
                )}
              </>
            ) : (
              <div className="bg-white rounded-lg p-12 text-center">
                <img src={noDataFound} alt="No Products Found" className="w-48 h-48 mx-auto mb-6" loading="lazy" />
                <h2 className="text-2xl font-medium mb-2">
                  {trimmedSearch
                    ? `No products matching "${trimmedSearch}"`
                    : selectedCategory
                    ? "This category doesn't have any products"
                    : "No products available"}
                </h2>
                <p className="text-gray-600 mb-6">
                  {trimmedSearch
                    ? (selectedCategory && selectedCategory !== 'all'
                        ? `Try another search term or switch to "All" categories.`
                        : "Try checking your spelling or searching a different keyword.")
                    : selectedCategory
                    ? "Select a different category or check back later."
                    : "Check back later for new products."}
                </p>
                <div className="w-full flex items-center justify-center px-4">
                  {trimmedSearch ? (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="w-full max-w-xs sm:w-auto min-w-[200px] px-8 py-3 bg-primaryButtonBackgroundColor text-white font-semibold rounded-full shadow-sm hover:shadow-md transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] text-sm whitespace-nowrap cursor-pointer"
                    >
                      Clear Search
                    </button>
                  ) : isStoreOwner ? (
                    isPaymentPending ? (
                      <button
                        onClick={() => {
                          if (store.subscriptionPlan) {
                            handleLaunchPayment(store.subscriptionPlan, store.subscriptionAmount || 2999);
                          } else {
                            setIsPlanModalOpen(true);
                          }
                        }}
                        className="w-full max-w-xs sm:w-auto min-w-[200px] px-8 py-3 bg-primaryButtonBackgroundColor text-white font-semibold rounded-full shadow-sm hover:shadow-md transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] text-sm whitespace-nowrap"
                      >
                        Complete Payment {store.subscriptionAmount ? `(₹${store.subscriptionAmount})` : ''}
                      </button>
                    ) : isSubscriptionExpired ? (
                      <button
                        onClick={() => setIsPlanModalOpen(true)}
                        className="w-full max-w-xs sm:w-auto min-w-[200px] px-8 py-3 bg-primaryButtonBackgroundColor text-white font-semibold rounded-full shadow-sm hover:shadow-md transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] text-sm whitespace-nowrap"
                      >
                        Renew Subscription
                      </button>
                    ) : canManageProducts ? (
                      <button
                        onClick={() => navigate('/add-product')}
                        className="w-full max-w-xs sm:w-auto min-w-[200px] px-8 py-3 bg-primaryButtonBackgroundColor gap-2 rounded-full flex items-center justify-center text-white font-semibold border border-gray-200 shadow-sm hover:shadow-md hover:border-gray-300 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] text-sm whitespace-nowrap"
                      >
                        Add Product
                      </button>
                    ) : (
                      <span className="w-full max-w-xs sm:w-auto min-w-[200px] px-6 py-3 bg-amber-100 text-amber-800 rounded-full font-medium border border-amber-200 shadow-sm text-sm text-center">
                        Wait for approval to add product
                      </span>
                    )
                  ) : (
                    <button
                      onClick={() => navigate('/home')}
                      className="w-full max-w-xs sm:w-auto min-w-[200px] px-8 py-3 bg-primaryButtonBackgroundColor gap-2 rounded-full flex items-center justify-center text-white font-semibold border border-gray-200 shadow-sm hover:shadow-md hover:border-gray-300 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] text-sm whitespace-nowrap"
                    >
                      Continue Shopping
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </>
      )}

      <canvas ref={qrCanvasRef} style={{ display: 'none' }} />

      <SubscriptionPlanModal
        isOpen={isPlanModalOpen}
        onClose={() => setIsPlanModalOpen(false)}
        onSelectPlan={handleSelectRenewalPlan}
        initialPlanId={store?.subscriptionPlan || '12_months'}
      />

      {/* Floating Store Cart Bar */}
      {storeCartCount > 0 && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 w-[92%] max-w-lg bg-gray-900/95 backdrop-blur-md text-white rounded-2xl p-3.5 shadow-2xl border border-gray-800 flex items-center justify-between animate-in slide-in-from-bottom-5">
          <div className="flex items-center gap-3 pl-2">
            <div className="relative">
              <ShoppingCart className="w-6 h-6 text-emerald-400" />
              <span className="absolute -top-2 -right-2 bg-emerald-500 text-white text-[10px] font-bold rounded-full w-4 h-4 flex items-center justify-center">
                {storeCartCount}
              </span>
            </div>
            <div>
              <div className="text-sm font-bold">₹{storeCartTotal.toLocaleString()}</div>
              <div className="text-[11px] text-gray-300">
                {storeCartCount} {storeCartCount === 1 ? 'item' : 'items'} in cart
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setIsCartDrawerOpen(true)}
            className="bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold text-xs sm:text-sm px-4 sm:px-5 py-2.5 rounded-xl flex items-center gap-2 transition-all shadow-md cursor-pointer"
          >
            View Cart & Order <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Store Cart Drawer */}
      <StoreCartDrawer
        store={store}
        isOpen={isCartDrawerOpen}
        onClose={() => setIsCartDrawerOpen(false)}
      />
    </main>
  );
};

export default StorePage;
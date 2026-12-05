import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import ProductForm from '../../components/store/ProductForm';
import { useAppContext } from '../../context/AppContext';
import { createNewProduct } from '../../services/productService';
import { getStoreByUserId } from '../../services/storeFirestoreService';
import { uploadMultipleImages } from '../../services/firebaseStorageService';
import { getCategoryById } from '../../services/firestore';
import { ArrowLeft } from 'lucide-react';
import { toast } from '../../utils/toast';
import { getStoreSubscriptionState } from '../../utils/storeStatusUtils';

// Utility function to convert to snake_case
function toSnakeCase(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

const AddProductPage = () => {
  const { user } = useAppContext();
  const navigate = useNavigate();
  const [storeId, setStoreId] = useState(null);
  const [storeData, setStoreData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    const fetchStore = async () => {
      if (user) {
        try {
          const currentUserId = user?.uid || user?.providerData?.[0]?.uid;
          const userEmail = user?.email || user?.providerData?.[0]?.email;
          const store = await getStoreByUserId(currentUserId, userEmail);
          if (store) {
            setStoreId(store.id);
            setStoreData(store);
          } else {
            console.error('No store found for this user.');
            toast.warning('You need to create a store first!');
            navigate('/vendordetails');
          }
        } catch (error) {
          console.error('Error fetching store:', error);
        } finally {
          setLoading(false);
        }
      } else {
        navigate('/login');
      }
    };

    fetchStore();
  }, [user, navigate]);

  const handleSubmit = async (formData) => {
    if (!user || !storeId || !storeData) {
      console.error('User not logged in or store not found.');
      toast.error('User not logged in or store not found.');
      return;
    }

    try {
      setUploading(true);
      let imageUrls = [];
      
      // Generate imagePath using store ID and product name
      const imagePath = `images/${toSnakeCase(storeData.id)}/${toSnakeCase(formData.name)}`;
      
      // Handle multiple image uploads
      if (formData.images && Array.isArray(formData.images) && formData.images.length > 0) {
        const uploadResult = await uploadMultipleImages(
          formData.images, 
          imagePath
        );
        
        if (uploadResult.success && uploadResult.urls) {
          imageUrls = uploadResult.urls;
          
          // If some images failed, show a warning
          if (uploadResult.errors && uploadResult.errors.length > 0) {
            console.warn('Some images failed to upload:', uploadResult.errors);
            toast.warning(`${uploadResult.errors.length} image(s) failed to upload, continuing with ${imageUrls.length} successful upload(s).`);
          }
        } else {
          throw new Error('Failed to upload images: ' + (uploadResult.errors?.join(', ') || 'Unknown error'));
        }
      } else {
        toast.warning('Please select at least one image.');
        setUploading(false);
        return;
      }

      // Fetch category data using categoryId or passed category
      let categoryData = formData.category || null;
      if (formData.categoryId && !categoryData) {
        try {
          categoryData = await getCategoryById(formData.categoryId);
        } catch (error) {
          console.warn('Could not fetch category:', error);
        }
      }

      // Create product data with uploaded image URLs and full objects
      const productData = {
        name: formData.name,
        description: formData.description || '',
        actualPrice: parseFloat(formData.actualPrice),
        discountPrice: parseFloat(formData.discountPrice),
        images: imageUrls,
        imagePath: imagePath,
        categoryId: formData.categoryId,
        category: categoryData, // Add full category object
        subcategoryIds: formData.subcategoryIds || [],
        storeId: storeId,
        store: storeData, // Add full store object
        userId: user.uid || user?.providerData?.[0]?.uid || '',
        isSecondHand: formData.isSecondHand || false,
        isOutOfStock: formData.isOutOfStock || false,
        isSoldOut: formData.isSoldOut || false,
        status: formData.status || 'instock',
        unit: formData.unit || 'pcs',
        unitValue: parseFloat(formData.unitValue) || 1,
        sizes: Array.isArray(formData.sizes) ? formData.sizes : [],
        weightOptions: Array.isArray(formData.weightOptions) ? formData.weightOptions : [],
      };

      const result = await createNewProduct(productData);
      
      if (result.success) {
        toast.success(result.message || 'Product added successfully!');
        navigate(`/vendor/${storeId}`);
      } else {
        toast.error(result.message || 'Failed to add product.');
      }
    } catch (error) {
      console.error('Error adding product:', error);
      toast.error('Failed to add product: ' + (error.message || 'Please try again.'));
    } finally {
      setUploading(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-gray-900"></div>
      </div>
    );
  }

  if (!storeId) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <h2 className="text-2xl font-bold mb-4">No Store Found</h2>
          <p className="text-gray-600 mb-4">You need to create a store before adding products.</p>
          <button
            onClick={() => navigate('/vendordetails')}
            className="px-6 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700"
          >
            Create Store
          </button>
        </div>
      </div>
    );
  }

  const storeSubState = storeData ? getStoreSubscriptionState(storeData) : null;
  if (storeData && storeSubState && !storeSubState.canManageProducts) {
    const title = storeSubState.isPaymentPending
      ? 'Payment Required'
      : storeSubState.isExpired
        ? 'Subscription Expired'
        : 'Pending Approval';
    const message = storeSubState.isPaymentPending
      ? 'Complete your store subscription payment before adding products.'
      : storeSubState.isExpired
        ? 'Your subscription has expired. Renew your plan to add products.'
        : 'Wait for approval to add product.';

    return (
      <div className="min-h-screen bg-gray-50 flex flex-col items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-lg p-8 max-w-md w-full text-center">
          <h2 className="text-2xl font-bold text-gray-900 mb-4">{title}</h2>
          <p className="text-gray-600 mb-8">{message}</p>
          <button
            onClick={() => navigate(`/vendor/${storeId}`)}
            className="w-full bg-primaryButtonBackgroundColor text-white border border-gray-200 font-semibold py-3 px-6 rounded-full shadow-sm hover:shadow-md transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98]"
          >
            Back to Store
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white">
      {uploading && (
        <div className="fixed inset-0 bg-gray-500/70 flex items-center justify-center z-50">
          <div className="bg-white p-6 rounded-lg shadow-xl flex flex-col items-center">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mb-4"></div>
            <p className="text-gray-700 font-medium">Uploading images and creating product...</p>
          </div>
        </div>
      )}
      
      <div className="max-w-7xl mx-auto px-4 py-8">
        <button
          type="button"
          onClick={() => navigate(`/vendor/${storeId}`)}
          className="px-4 py-1.5 mb-4 text-sm cursor-pointer text-gray-700 hover:text-gray-900 bg-gray-100 hover:bg-gray-200 rounded-full transition-colors w-fit flex items-center gap-2 font-medium"
          disabled={uploading}
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to Store</span>
        </button>
        <div className="max-w-sm w-full mx-auto">
          <h2 className="text-2xl font-bold text-center mt-4 mb-6">Add New Product</h2>
          <ProductForm
            onSubmit={handleSubmit}
            submitButtonText={uploading ? "Uploading..." : "Add Product"}
            storeId={storeId}
            userId={user?.uid || user?.providerData?.[0]?.uid || ''}
          />
        </div>
      </div>
    </div>
  );
};

export default AddProductPage;
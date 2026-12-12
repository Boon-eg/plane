# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import os
from unittest.mock import Mock, patch
import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from plane.settings.storage import S3Storage


@pytest.mark.unit
class TestS3StorageSignedURLExpiration:
    """Test the configurable signed URL expiration in S3Storage"""

    @patch.dict(os.environ, {}, clear=True)
    @patch("plane.settings.storage.boto3")
    def test_default_expiration_without_env_variable(self, mock_boto3):
        """Test that default expiration is 3600 seconds when env variable is not set"""
        # Mock the boto3 client
        mock_boto3.client.return_value = Mock()

        # Create S3Storage instance without SIGNED_URL_EXPIRATION env variable
        storage = S3Storage()

        # Assert default expiration is 3600
        assert storage.signed_url_expiration == 3600

    @patch.dict(os.environ, {"SIGNED_URL_EXPIRATION": "30"}, clear=True)
    @patch("plane.settings.storage.boto3")
    def test_custom_expiration_with_env_variable(self, mock_boto3):
        """Test that expiration is read from SIGNED_URL_EXPIRATION env variable"""
        # Mock the boto3 client
        mock_boto3.client.return_value = Mock()

        # Create S3Storage instance with SIGNED_URL_EXPIRATION=30
        storage = S3Storage()

        # Assert expiration is 30
        assert storage.signed_url_expiration == 30

    @patch.dict(os.environ, {"SIGNED_URL_EXPIRATION": "300"}, clear=True)
    @patch("plane.settings.storage.boto3")
    def test_custom_expiration_multiple_values(self, mock_boto3):
        """Test that expiration works with different custom values"""
        # Mock the boto3 client
        mock_boto3.client.return_value = Mock()

        # Create S3Storage instance with SIGNED_URL_EXPIRATION=300
        storage = S3Storage()

        # Assert expiration is 300
        assert storage.signed_url_expiration == 300

    @patch.dict(
        os.environ,
        {
            "AWS_ACCESS_KEY_ID": "test-key",
            "AWS_SECRET_ACCESS_KEY": "test-secret",
            "AWS_S3_BUCKET_NAME": "test-bucket",
            "AWS_REGION": "us-east-1",
        },
        clear=True,
    )
    @patch("plane.settings.storage.boto3")
    def test_generate_presigned_post_uses_default_expiration(self, mock_boto3):
        """Test that generate_presigned_post uses the configured default expiration"""
        # Mock the boto3 client and its response
        mock_s3_client = Mock()
        mock_s3_client.generate_presigned_post.return_value = {
            "url": "https://test-url.com",
            "fields": {},
        }
        mock_boto3.client.return_value = mock_s3_client

        # Create S3Storage instance
        storage = S3Storage()

        # Call generate_presigned_post without explicit expiration
        storage.generate_presigned_post("test-object", "image/png", 1024)

        # Assert that the boto3 method was called with the default expiration (3600)
        mock_s3_client.generate_presigned_post.assert_called_once()
        call_kwargs = mock_s3_client.generate_presigned_post.call_args[1]
        assert call_kwargs["ExpiresIn"] == 3600

    @patch.dict(
        os.environ,
        {
            "AWS_ACCESS_KEY_ID": "test-key",
            "AWS_SECRET_ACCESS_KEY": "test-secret",
            "AWS_S3_BUCKET_NAME": "test-bucket",
            "AWS_REGION": "us-east-1",
            "SIGNED_URL_EXPIRATION": "60",
        },
        clear=True,
    )
    @patch("plane.settings.storage.boto3")
    def test_generate_presigned_post_uses_custom_expiration(self, mock_boto3):
        """Test that generate_presigned_post uses custom expiration from env variable"""
        # Mock the boto3 client and its response
        mock_s3_client = Mock()
        mock_s3_client.generate_presigned_post.return_value = {
            "url": "https://test-url.com",
            "fields": {},
        }
        mock_boto3.client.return_value = mock_s3_client

        # Create S3Storage instance with SIGNED_URL_EXPIRATION=60
        storage = S3Storage()

        # Call generate_presigned_post without explicit expiration
        storage.generate_presigned_post("test-object", "image/png", 1024)

        # Assert that the boto3 method was called with custom expiration (60)
        mock_s3_client.generate_presigned_post.assert_called_once()
        call_kwargs = mock_s3_client.generate_presigned_post.call_args[1]
        assert call_kwargs["ExpiresIn"] == 60

    @patch.dict(
        os.environ,
        {
            "AWS_ACCESS_KEY_ID": "test-key",
            "AWS_SECRET_ACCESS_KEY": "test-secret",
            "AWS_S3_BUCKET_NAME": "test-bucket",
            "AWS_REGION": "us-east-1",
        },
        clear=True,
    )
    @patch("plane.settings.storage.boto3")
    def test_generate_presigned_url_uses_default_expiration(self, mock_boto3):
        """Test that generate_presigned_url uses the configured default expiration"""
        # Mock the boto3 client and its response
        mock_s3_client = Mock()
        mock_s3_client.generate_presigned_url.return_value = "https://test-url.com"
        mock_boto3.client.return_value = mock_s3_client

        # Create S3Storage instance
        storage = S3Storage()

        # Call generate_presigned_url without explicit expiration
        storage.generate_presigned_url("test-object")

        # Assert that the boto3 method was called with the default expiration (3600)
        mock_s3_client.generate_presigned_url.assert_called_once()
        call_kwargs = mock_s3_client.generate_presigned_url.call_args[1]
        assert call_kwargs["ExpiresIn"] == 3600

    @patch.dict(
        os.environ,
        {
            "AWS_ACCESS_KEY_ID": "test-key",
            "AWS_SECRET_ACCESS_KEY": "test-secret",
            "AWS_S3_BUCKET_NAME": "test-bucket",
            "AWS_REGION": "us-east-1",
            "SIGNED_URL_EXPIRATION": "30",
        },
        clear=True,
    )
    @patch("plane.settings.storage.boto3")
    def test_generate_presigned_url_uses_custom_expiration(self, mock_boto3):
        """Test that generate_presigned_url uses custom expiration from env variable"""
        # Mock the boto3 client and its response
        mock_s3_client = Mock()
        mock_s3_client.generate_presigned_url.return_value = "https://test-url.com"
        mock_boto3.client.return_value = mock_s3_client

        # Create S3Storage instance with SIGNED_URL_EXPIRATION=30
        storage = S3Storage()

        # Call generate_presigned_url without explicit expiration
        storage.generate_presigned_url("test-object")

        # Assert that the boto3 method was called with custom expiration (30)
        mock_s3_client.generate_presigned_url.assert_called_once()
        call_kwargs = mock_s3_client.generate_presigned_url.call_args[1]
        assert call_kwargs["ExpiresIn"] == 30

    @patch.dict(
        os.environ,
        {
            "AWS_ACCESS_KEY_ID": "test-key",
            "AWS_SECRET_ACCESS_KEY": "test-secret",
            "AWS_S3_BUCKET_NAME": "test-bucket",
            "AWS_REGION": "us-east-1",
            "SIGNED_URL_EXPIRATION": "30",
        },
        clear=True,
    )
    @patch("plane.settings.storage.boto3")
    def test_explicit_expiration_overrides_default(self, mock_boto3):
        """Test that explicit expiration parameter overrides the default"""
        # Mock the boto3 client and its response
        mock_s3_client = Mock()
        mock_s3_client.generate_presigned_url.return_value = "https://test-url.com"
        mock_boto3.client.return_value = mock_s3_client

        # Create S3Storage instance with SIGNED_URL_EXPIRATION=30
        storage = S3Storage()

        # Call generate_presigned_url with explicit expiration=120
        storage.generate_presigned_url("test-object", expiration=120)

        # Assert that the boto3 method was called with explicit expiration (120)
        mock_s3_client.generate_presigned_url.assert_called_once()
        call_kwargs = mock_s3_client.generate_presigned_url.call_args[1]
        assert call_kwargs["ExpiresIn"] == 120


@pytest.mark.unit
class TestS3StorageDefaultStorage:
    """S3Storage is STORAGES["default"]; FileField saves go through S3Boto3Storage._save.

    ``__init__`` never called ``super().__init__()``, so ``location`` was missing and
    every direct file upload raised ``AttributeError: 'S3Storage' object has no
    attribute 'location'``.
    """

    @patch("plane.settings.storage.boto3")
    def test_base_storage_attributes_are_initialised(self, mock_boto3):
        mock_boto3.client.return_value = Mock()

        storage = S3Storage()

        assert storage.location == ""
        assert storage._normalize_name("ws/file.png") == "ws/file.png"

    @patch("plane.settings.storage.boto3")
    def test_filefield_uploads_carry_no_acl(self, mock_boto3, settings):
        """No ACL is sent, even when the AWS_DEFAULT_ACL setting names one."""
        settings.AWS_DEFAULT_ACL = "public-read"

        storage = S3Storage()
        upload = SimpleUploadedFile("a.png", b"x", content_type="image/png")

        assert storage.default_acl is None
        assert "ACL" not in storage._get_write_parameters("ws/a.png", upload)


@pytest.mark.unit
class TestS3StorageObjectMetadata:
    """``get_object_metadata`` returns None for a missing object without reporting it."""

    @pytest.mark.parametrize("code, logged", [("404", False), ("NoSuchKey", False), ("403", True)])
    @patch("plane.settings.storage.log_exception")
    @patch("plane.settings.storage.boto3")
    def test_missing_object_is_not_logged(self, mock_boto3, mock_log, code, logged):
        from botocore.exceptions import ClientError

        client = Mock()
        client.head_object.side_effect = ClientError({"Error": {"Code": code}}, "HeadObject")
        mock_boto3.client.return_value = client

        assert S3Storage().get_object_metadata("ws/missing.png") is None
        assert mock_log.called is logged


@pytest.mark.unit
class TestS3StoragePutUploads:
    """Fork addition: signed PUT uploads for stores without form uploads (Cloudflare R2)"""

    ENV = {
        "AWS_ACCESS_KEY_ID": "test-key",
        "AWS_SECRET_ACCESS_KEY": "test-secret",
        "AWS_S3_BUCKET_NAME": "test-bucket",
        "AWS_REGION": "auto",
        "AWS_S3_ENDPOINT_URL": "https://account.r2.cloudflarestorage.com",
    }

    @patch.dict(os.environ, ENV, clear=True)
    def test_form_upload_is_the_default(self):
        storage = S3Storage()
        assert storage.upload_method == "POST"
        upload = storage.generate_presigned_post("test-object", "image/png", 1024)
        assert "method" not in upload
        assert "policy" in upload["fields"]

    @patch.dict(os.environ, {**ENV, "AWS_S3_UPLOAD_METHOD": "put"}, clear=True)
    def test_put_upload_signs_type_and_exact_size(self):
        from urllib.parse import parse_qs, urlparse

        storage = S3Storage()
        upload = storage.generate_presigned_post("abc-photo.png", "image/png", 1024)

        assert upload["method"] == "PUT"
        assert upload["fields"] == {"Content-Type": "image/png", "key": "abc-photo.png"}
        url = urlparse(upload["url"])
        assert url.netloc == "account.r2.cloudflarestorage.com"
        assert url.path == "/test-bucket/abc-photo.png"
        query = parse_qs(url.query)
        # the content type and the declared size are part of the signature
        assert query["X-Amz-SignedHeaders"] == ["content-length;content-type;host"]
        assert query["X-Amz-Expires"] == ["3600"]
        # a different declared size gives a different signature
        other = storage.generate_presigned_post("abc-photo.png", "image/png", 2048)
        assert parse_qs(urlparse(other["url"]).query)["X-Amz-Signature"] != query["X-Amz-Signature"]

    @patch.dict(os.environ, {**ENV, "AWS_S3_UPLOAD_METHOD": "PUT", "SIGNED_URL_EXPIRATION": "60"}, clear=True)
    def test_put_upload_uses_configured_expiration(self):
        from urllib.parse import parse_qs, urlparse

        storage = S3Storage()
        upload = storage.generate_presigned_post("test-object", "image/png", 10)
        assert parse_qs(urlparse(upload["url"]).query)["X-Amz-Expires"] == ["60"]
